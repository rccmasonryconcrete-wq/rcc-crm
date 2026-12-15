import { useState, useEffect, useRef } from "react";
import { useListInvoices, getListInvoicesQueryKey } from "@workspace/api-client-react";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { daysSince, urgencyFor, URGENCY_CARD, URGENCY_HEADER, URGENCY_BANNER_CLASS } from "@/lib/urgency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Textarea } from "@/components/ui/textarea";
import { MoreHorizontal, Receipt, DollarSign, Send, Loader2, PieChart, PenLine, CheckCircle, Clock, Search, ScrollText, FileUp, Upload, X, User, Calendar, Pencil, Paperclip, AlertCircle, FileText, Mail, Plus, Trash2, Archive, ArchiveRestore } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocation } from "wouter";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { motion, AnimatePresence } from "framer-motion";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface PaymentMilestone {
  label: string;
  percent: number;
  amount: number | string;
  paid: boolean;
  paidAt?: string;
}

interface InvoiceAttachmentItem {
  name: string;
  url?: string;
  driveFileId?: string;
  category?: string;
  uploadedAt?: string;
  requiresSignature?: boolean;
  signatureData?: string;
  signerName?: string;
  signedAt?: string;
}

interface SignForState {
  invoiceId: number;
  attachmentIndex: number;
  attachmentName: string;
  via: "email" | "sms" | "both";
}

interface DepositAllocation {
  profitPct: string;
  overheadPct: string;
  materialsPct: string;
  laborPct: string;
  taxPct: string;
}

const DEFAULT_ALLOCATION: DepositAllocation = { profitPct: "0", overheadPct: "0", materialsPct: "0", laborPct: "0", taxPct: "0" };

const STAGES = [
  { id: "draft", label: "Draft", color: "bg-slate-400", light: "border-slate-200 bg-slate-50/40 dark:border-slate-800 dark:bg-slate-950/30" },
  { id: "sent", label: "Sent", color: "bg-blue-500", light: "border-blue-200 bg-blue-50/40 dark:border-blue-800 dark:bg-blue-950/30" },
  { id: "partial", label: "Partial", color: "bg-amber-500", light: "border-amber-200 bg-amber-50/40 dark:border-amber-800 dark:bg-amber-950/30" },
  { id: "paid", label: "Paid", color: "bg-green-500", light: "border-green-200 bg-green-50/40 dark:border-green-800 dark:bg-green-950/30" },
] as const;

type StageId = typeof STAGES[number]["id"];

const DOC_CATEGORIES = ["general", "permit", "signed-quote", "survey", "drawing", "receipt", "contract"] as const;

async function apiPut(path: string, body: unknown) {
  const res = await fetch(`${BASE}/api${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

export default function Invoices() {
  const t = useT();
  const [searchQuery, setSearchQuery] = useState("");
  // Paid invoices are treated as "archived": they drop out of the default
  // active view and only show when this toggle is on. Marking an invoice paid
  // also archives its job + scheduled lead on the server.
  const [showArchived, setShowArchived] = useState(false);
  const [allocationInvoiceId, setAllocationInvoiceId] = useState<number | null>(null);
  const [allocForm, setAllocForm] = useState<DepositAllocation>(DEFAULT_ALLOCATION);
  const [signForState, setSignForState] = useState<SignForState | null>(null);
  const [sendingSignature, setSendingSignature] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [, setLocation] = useLocation();

  // Document import state
  const [importOpen, setImportOpen] = useState(false);
  const [importInvoiceId, setImportInvoiceId] = useState<string>("");
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importFileName, setImportFileName] = useState("");
  const [importCategory, setImportCategory] = useState<string>("general");
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Edit invoice state
  type InvoiceLineItemForm = { description: string; quantity: string; unitPrice: string };
  const [editingInvoice, setEditingInvoice] = useState<any | null>(null);
  const [invoiceForm, setInvoiceForm] = useState<{ title: string; dueDate: string; taxRate: string; notes: string; lineItems: InvoiceLineItemForm[] }>({
    title: "",
    dueDate: "",
    taxRate: "0",
    notes: "",
    lineItems: [{ description: "", quantity: "1", unitPrice: "0" }],
  });
  const [savingInvoice, setSavingInvoice] = useState(false);
  const [invoiceConflictOpen, setInvoiceConflictOpen] = useState(false);
  const [reloadingInvoice, setReloadingInvoice] = useState(false);

  const { data: existingAllocation } = useQuery<DepositAllocation | null>({
    queryKey: ["deposit-allocations", allocationInvoiceId],
    queryFn: async () => {
      if (!allocationInvoiceId) return null;
      const res = await fetch(`${BASE}/api/invoices/${allocationInvoiceId}/deposit-allocations`);
      if (!res.ok) return null;
      return res.json();
    },
    enabled: !!allocationInvoiceId,
  });

  const saveAllocationMutation = useMutation({
    mutationFn: (data: DepositAllocation) =>
      apiPut(`/invoices/${allocationInvoiceId}/deposit-allocations`, {
        profitPct: Number(data.profitPct),
        overheadPct: Number(data.overheadPct),
        materialsPct: Number(data.materialsPct),
        laborPct: Number(data.laborPct),
        taxPct: Number(data.taxPct),
      }),
    onSuccess: () => { toast({ title: t("invoices.depositAllocationSaved") }); setAllocationInvoiceId(null); },
    onError: () => toast({ title: t("invoices.failedToSaveAllocation"), variant: "destructive" }),
  });

  const openAllocation = (invoiceId: number) => {
    setAllocationInvoiceId(invoiceId);
    setAllocForm(DEFAULT_ALLOCATION);
  };

  useEffect(() => {
    if (existingAllocation) setAllocForm({ profitPct: existingAllocation.profitPct, overheadPct: existingAllocation.overheadPct, materialsPct: existingAllocation.materialsPct, laborPct: existingAllocation.laborPct, taxPct: existingAllocation.taxPct });
  }, [existingAllocation]);

  const allocTotal = ["profitPct", "overheadPct", "materialsPct", "laborPct", "taxPct"]
    .reduce((s, k) => s + Number(allocForm[k as keyof DepositAllocation] || 0), 0);

  const { data: invoices, isLoading } = useListInvoices();

  const { data: signingStatuses } = useQuery<Record<string, { status: string; sentVia?: string }>>({
    queryKey: ["signing-statuses", invoices?.map(i => i.id)],
    queryFn: async () => {
      if (!invoices || invoices.length === 0) return {};
      const keys: string[] = [];
      invoices.forEach(inv => {
        (inv.attachments as InvoiceAttachmentItem[] || []).forEach((a, idx) => {
          if (a.requiresSignature) keys.push(`${inv.id}:${idx}`);
        });
      });
      if (keys.length === 0) return {};
      const results = await Promise.all(
        keys.map(async key => {
          const [invoiceId, idx] = key.split(":");
          const res = await fetch(`${BASE}/api/signing-status?documentType=invoice_attachment&documentId=${invoiceId}&attachmentIndex=${idx}`, { credentials: "include" });
          if (!res.ok) return { key, status: "unsigned" };
          const data = await res.json();
          return { key, ...data };
        })
      );
      return Object.fromEntries(results.map(r => [r.key, { status: r.status, sentVia: r.sentVia }]));
    },
    enabled: !!invoices && invoices.length > 0,
    staleTime: 30000,
  });

  async function handleSendForSignature() {
    if (!signForState) return;
    setSendingSignature(true);
    try {
      const res = await fetch(`${BASE}/api/signing/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          documentType: "invoice_attachment",
          documentId: signForState.invoiceId,
          attachmentIndex: signForState.attachmentIndex,
          via: signForState.via,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("invoices.failedToSendShort"));
      const list = data.sent?.join(", ");
      toast({ title: t("invoices.signingRequestSent"), description: data.errors?.length ? t("invoices.sentToWarning", { list, warnings: data.errors.join("; ") }) : t("invoices.sentTo", { list }) });
      setSignForState(null);
      queryClient.invalidateQueries({ queryKey: ["signing-statuses"] });
    } catch (err: unknown) {
      toast({ title: t("invoices.failedToSendShort"), description: err instanceof Error ? err.message : t("status.unknownError"), variant: "destructive" });
    } finally {
      setSendingSignature(false);
    }
  }

  async function handleSendToClient(invoiceId: number) {
    try {
      const res = await fetch(`${BASE}/api/invoices/${invoiceId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "sent" }),
      });
      if (!res.ok) throw new Error("Failed to update");
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      toast({ title: t("invoices.invoiceSent"), description: t("invoices.invoiceSentDesc") });
    } catch {
      toast({ title: t("status.error"), description: t("invoices.failedUpdateStatus"), variant: "destructive" });
    }
  }

  async function handleEmailInvoice(invoiceId: number) {
    try {
      toast({ title: t("invoices.sendingInvoice"), description: t("invoices.sendingInvoiceDesc") });
      const res = await fetch(`${BASE}/api/invoices/${invoiceId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t("invoices.failedToSendInvoice"));
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      toast({ title: t("invoices.invoiceEmailed"), description: t("invoices.invoiceEmailedTo", { to: data.sentTo }) });
    } catch (err: unknown) {
      toast({
        title: t("invoices.failedToSendInvoice"),
        description: err instanceof Error ? err.message : t("status.unknownError"),
        variant: "destructive",
      });
    }
  }

  async function handleToggleContractorPaid(invoiceId: number, current: boolean) {
    const next = !current;
    try {
      const res = await fetch(`${BASE}/api/invoices/${invoiceId}/contractor-paid`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contractorPaidOut: next }),
      });
      if (!res.ok) throw new Error("Failed to update");
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      toast({ title: next ? t("invoices.contractorMarkedPaid") : t("invoices.contractorMarkedUnpaid") });
    } catch {
      toast({ title: t("status.error"), description: t("invoices.statusUpdateFailed"), variant: "destructive" });
    }
  }

  async function handleTogglePaid(invoiceId: number, currentStatus: string) {
    const newStatus = currentStatus === "paid" ? "draft" : "paid";
    try {
      const res = await fetch(`${BASE}/api/invoices/${invoiceId}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      if (!res.ok) throw new Error("Failed to update");
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      toast({ title: newStatus === "paid" ? t("invoices.markedPaid") : t("invoices.markedUnpaid") });
    } catch {
      toast({ title: t("status.error"), description: t("invoices.statusUpdateFailed"), variant: "destructive" });
    }
  }

  function openImportFor(invoiceId?: number) {
    setImportInvoiceId(invoiceId ? String(invoiceId) : "");
    setImportFile(null);
    setImportFileName("");
    setImportCategory("general");
    setImportOpen(true);
  }

  function openEditInvoice(inv: any) {
    setEditingInvoice(inv);
    const items: InvoiceLineItemForm[] = Array.isArray(inv.lineItems) && inv.lineItems.length > 0
      ? inv.lineItems.map((li: any) => ({
          description: String(li.description ?? ""),
          quantity: String(li.quantity ?? 1),
          unitPrice: String(li.unitPrice ?? 0),
        }))
      : [{ description: "", quantity: "1", unitPrice: "0" }];
    setInvoiceForm({
      title: inv.title ?? "",
      dueDate: inv.dueDate ? String(inv.dueDate).slice(0, 10) : "",
      taxRate: String(inv.taxRate ?? 0),
      notes: inv.notes ?? "",
      lineItems: items,
    });
  }

  function closeEditInvoice() {
    setEditingInvoice(null);
  }

  function updateLineItem(idx: number, patch: Partial<InvoiceLineItemForm>) {
    setInvoiceForm(f => ({
      ...f,
      lineItems: f.lineItems.map((li, i) => i === idx ? { ...li, ...patch } : li),
    }));
  }

  function addLineItem() {
    setInvoiceForm(f => ({ ...f, lineItems: [...f.lineItems, { description: "", quantity: "1", unitPrice: "0" }] }));
  }

  function removeLineItem(idx: number) {
    setInvoiceForm(f => ({
      ...f,
      lineItems: f.lineItems.length > 1 ? f.lineItems.filter((_, i) => i !== idx) : f.lineItems,
    }));
  }

  async function handleSaveInvoice() {
    if (!editingInvoice) return;
    if (!editingInvoice.updatedAt) {
      toast({ title: t("invoices.failedToUpdate"), variant: "destructive" });
      return;
    }
    if (!invoiceForm.title.trim()) {
      toast({ title: t("invoices.titleRequired"), variant: "destructive" });
      return;
    }
    setSavingInvoice(true);
    try {
      const lineItems = invoiceForm.lineItems
        .filter(li => li.description.trim() || Number(li.quantity) > 0 || Number(li.unitPrice) > 0)
        .map(li => {
          const qty = Number(li.quantity) || 0;
          const price = Number(li.unitPrice) || 0;
          return {
            description: li.description,
            quantity: qty,
            unitPrice: price,
            total: qty * price,
          };
        });

      const res = await fetch(`${BASE}/api/invoices/${editingInvoice.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          // Preserve existing fields the form does not edit so the PUT
          // doesn't clobber them (the API replaces the whole row).
          clientId: editingInvoice.clientId,
          jobId: editingInvoice.jobId ?? null,
          estimateId: editingInvoice.estimateId ?? null,
          status: editingInvoice.status,
          amountPaid: Number(editingInvoice.amountPaid ?? 0),
          paymentScheduleType: editingInvoice.paymentScheduleType ?? "standard",
          paymentMilestones: editingInvoice.paymentMilestones ?? [],
          attachments: editingInvoice.attachments ?? [],
          paidDate: editingInvoice.paidDate ?? null,
          // Edited fields
          title: invoiceForm.title.trim(),
          dueDate: invoiceForm.dueDate || null,
          taxRate: Number(invoiceForm.taxRate) || 0,
          notes: invoiceForm.notes,
          lineItems,
          expectedUpdatedAt: editingInvoice.updatedAt,
        }),
      });

      if (res.status === 409) {
        let body: any = null;
        try { body = await res.json(); } catch {}
        if (body?.code === "stale_write") {
          setInvoiceConflictOpen(true);
          return;
        }
      }

      if (!res.ok) {
        toast({ title: t("invoices.failedToUpdate"), variant: "destructive" });
        return;
      }

      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      toast({ title: t("invoices.invoiceUpdated") });
      closeEditInvoice();
    } catch {
      toast({ title: t("invoices.failedToUpdate"), variant: "destructive" });
    } finally {
      setSavingInvoice(false);
    }
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFile(file);
    if (!importFileName) setImportFileName(file.name.replace(/\.[^.]+$/, ""));
  }

  async function handleImport() {
    if (!importFile || !importInvoiceId || !importFileName.trim()) return;
    setImporting(true);
    try {
      const ext = importFile.name.includes(".") ? "." + importFile.name.split(".").pop() : "";
      const finalName = importFileName.trim() + ext;
      const formData = new FormData();
      formData.append("file", importFile);
      formData.append("fileName", finalName);
      formData.append("category", importCategory);

      const res = await fetch(`${BASE}/api/invoices/${importInvoiceId}/attachments/upload`, {
        method: "POST",
        body: formData,
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Upload failed" }));
        throw new Error(err.error || "Upload failed");
      }
      toast({ title: t("invoices.documentAttached"), description: t("invoices.documentAttachedDesc", { name: finalName }) });
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      setImportOpen(false);
    } catch (err: unknown) {
      toast({ title: t("invoices.importFailed"), description: err instanceof Error ? err.message : t("status.unknownError"), variant: "destructive" });
    } finally {
      setImporting(false);
    }
  }

  const { formatCurrency } = useLocaleFormatters();

  const filteredInvoices = (invoices ?? []).filter((inv) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const qNorm = q.replace(/[^a-z0-9]/g, "");
    const rccNorm = ((inv as any).leadRccNumber || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return (
      inv.title?.toLowerCase().includes(q) ||
      inv.invoiceNumber?.toLowerCase().includes(q) ||
      inv.clientName?.toLowerCase().includes(q) ||
      inv.status?.toLowerCase().includes(q) ||
      String(inv.total ?? "").includes(q) ||
      (qNorm && rccNorm && rccNorm.includes(qNorm))
    );
  });

  const invoicesByStage = (stage: StageId) => filteredInvoices.filter((inv) => {
    if (stage === "draft") return inv.status === "draft";
    if (stage === "sent") return inv.status === "sent";
    if (stage === "partial") return inv.status === "partial";
    if (stage === "paid") return inv.status === "paid";
    return false;
  });

  // Archived = client paid AND contractor paid out. Invoices that are paid
  // but still awaiting the contractor payout stay in the active view so the
  // office remembers to settle the payout before the work disappears.
  const isArchivedInvoice = (inv: (typeof filteredInvoices)[number]) =>
    inv.status === "paid" && !!inv.contractorPaidOut;
  const archivedInvoices = filteredInvoices.filter(isArchivedInvoice);
  const activeInvoices = filteredInvoices.filter((inv) => !isArchivedInvoice(inv));
  const visibleInvoices = showArchived ? archivedInvoices : activeInvoices;

  // NaN-safe day counter shared with the RTP leads page (invalid or
  // missing dates count as age 0, never as urgent).
  const daysSinceCreated = (createdAt: string | Date | null | undefined) => daysSince(createdAt);

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader
        title={t("page.invoices.title")}
        description={t("page.invoices.desc")}
      >
        <Button onClick={() => openImportFor()} className="gap-2 rounded-xl">
          <FileUp className="h-4 w-4" /> {t("invoices.importDocument")}
        </Button>
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative max-w-sm flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder={t("form.searchByNameRcc")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9"
          />
        </div>
        <Button
          type="button"
          variant={showArchived ? "default" : "outline"}
          onClick={() => setShowArchived((v) => !v)}
          className="gap-2 rounded-xl"
          data-testid="button-toggle-archived"
        >
          {showArchived ? <ArchiveRestore className="h-4 w-4" /> : <Archive className="h-4 w-4" />}
          {showArchived ? "Active Invoices" : "Archived"}
          <span className="ml-1 rounded-full bg-background/20 px-2 py-0.5 text-xs font-semibold">
            {showArchived ? activeInvoices.length : archivedInvoices.length}
          </span>
        </Button>
      </div>

      {isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array(6).fill(0).map((_, i) => <Skeleton key={i} className="h-56 rounded-2xl" />)}
        </div>
      ) : visibleInvoices.length === 0 ? (
        <div className="text-center py-16 text-muted-foreground">
          {searchQuery
            ? t("table.noMatchingInvoices")
            : showArchived
              ? t("invoices.noArchived")
              : t("table.noInvoicesFound")}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <AnimatePresence>
            {visibleInvoices.map((inv) => {
              const age = daysSinceCreated(inv.createdAt);
              // Same traffic-light aging concept as the RTP leads page:
              // green for the first two days, orange on day 2, red (with
              // an URGENT banner) once the invoice has sat 3+ days without
              // being paid. Paid invoices are done — no urgency.
              const urgency = inv.status === "paid" ? null : urgencyFor(age);
              const attachments = (inv.attachments as InvoiceAttachmentItem[] | undefined) ?? [];
              const milestones = Array.isArray(inv.paymentMilestones) ? (inv.paymentMilestones as PaymentMilestone[]) : [];
              const hasMilestones = inv.paymentScheduleType === 'deposit_schedule' && milestones.length > 0;
              const sigAttachments = attachments.filter(a => a.requiresSignature);
              const stage = STAGES.find(s => s.id === inv.status);
              const estimateId = (inv as { estimateId?: number }).estimateId;
              return (
                <motion.div
                  key={inv.id}
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.18 }}
                >
                  <Card
                    className={`hover:shadow-lg transition-shadow rounded-2xl overflow-hidden cursor-pointer ${
                      urgency ? URGENCY_CARD[urgency] : "border-border/50"
                    }`}
                    data-urgency={urgency ?? undefined}
                    onClick={() => setLocation(`/invoices/${inv.id}/folder`)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setLocation(`/invoices/${inv.id}/folder`);
                      }
                    }}
                    data-testid={`button-open-invoice-folder-${inv.id}`}
                  >
                    {urgency === "red" && (
                      <div
                        className={URGENCY_BANNER_CLASS}
                        data-testid={`banner-invoice-urgent-${inv.id}`}
                      >
                        {t("invoices.urgentDays", { count: age })}
                      </div>
                    )}
                    <div className={`px-4 py-3 flex items-center justify-between border-b ${
                      urgency ? URGENCY_HEADER[urgency] : "bg-primary/5 border-border/30"
                    }`}>
                      <div className="flex items-center gap-2 min-w-0">
                        <Receipt className="h-5 w-5 text-primary shrink-0" />
                        <span className="font-semibold text-sm truncate">#{inv.invoiceNumber}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                        {estimateId && (
                          <button
                            onClick={(e) => { e.stopPropagation(); setLocation(`/view-quote/${estimateId}`); }}
                            className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                            title="View Signed Quote"
                          >
                            <FileText className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          onClick={(e) => { e.stopPropagation(); openImportFor(inv.id); }}
                          className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                          title="Upload Document"
                        >
                          <Upload className="h-3.5 w-3.5" />
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              onClick={(e) => e.stopPropagation()}
                              className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                              title={t("invoices.moreActions")}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-56 rounded-xl">
                            <DropdownMenuItem className="cursor-pointer" onClick={() => openEditInvoice(inv)}>
                              <Pencil className="mr-2 h-4 w-4" /> Edit Invoice
                            </DropdownMenuItem>
                            {inv.status === "draft" && (
                              <DropdownMenuItem className="cursor-pointer" onClick={() => handleSendToClient(inv.id)}>
                                <Send className="mr-2 h-4 w-4" /> Send to Client
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem className="cursor-pointer" onClick={() => handleEmailInvoice(inv.id)}>
                              <Mail className="mr-2 h-4 w-4" /> Send Invoice to Client
                            </DropdownMenuItem>
                            {estimateId && (
                              <DropdownMenuItem className="cursor-pointer" onClick={() => setLocation(`/view-quote/${estimateId}`)}>
                                <ScrollText className="mr-2 h-4 w-4" /> View Signed Quote
                              </DropdownMenuItem>
                            )}
                            {attachments
                              .map((a, idx) => ({ a, idx }))
                              .filter(({ a }) => a.requiresSignature && !a.signedAt)
                              .map(({ a, idx }) => (
                                <DropdownMenuItem
                                  key={idx}
                                  className="cursor-pointer"
                                  onClick={() => setSignForState({ invoiceId: inv.id, attachmentIndex: idx, attachmentName: a.name, via: "email" })}
                                >
                                  <PenLine className="mr-2 h-4 w-4" /> Send for Signature
                                </DropdownMenuItem>
                              ))}
                            <DropdownMenuItem className="cursor-pointer" onClick={() => openAllocation(inv.id)}>
                              <PieChart className="mr-2 h-4 w-4" /> Deposit Allocation
                            </DropdownMenuItem>
                            <DropdownMenuItem className="cursor-pointer">
                              <DollarSign className="mr-2 h-4 w-4" /> Record Payment
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>

                    <CardContent className="p-4 space-y-2">
                      <div className="font-medium text-foreground text-sm truncate">{inv.title}</div>

                      {inv.clientName && (
                        <div className="text-xs text-muted-foreground flex items-center">
                          <User className="h-3 w-3 mr-1.5 shrink-0" /> {inv.clientName}
                        </div>
                      )}

                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-muted-foreground">
                          Total {formatCurrency(inv.total)}
                        </Badge>
                        {Number(inv.balance) > 0 ? (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-red-700 border-red-300">
                            Bal {formatCurrency(inv.balance)}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-green-700 border-green-300">
                            Paid in full
                          </Badge>
                        )}
                        {inv.status === "paid" && !inv.contractorPaidOut && (
                          <Badge
                            variant="outline"
                            className="text-[10px] px-1.5 py-0 flex items-center gap-1 text-amber-700 border-amber-300 bg-amber-50 dark:text-amber-400 dark:border-amber-700 dark:bg-amber-950/40"
                            data-testid={`badge-awaiting-payout-${inv.id}`}
                          >
                            <Clock className="h-3 w-3" />
                            {t("invoices.awaitingContractorPayout")}
                          </Badge>
                        )}
                      </div>

                      {hasMilestones && (
                        <div className="flex flex-wrap gap-1">
                          {milestones.map((m, i) => (
                            <span
                              key={i}
                              className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full font-medium border ${m.paid ? 'bg-green-50 text-green-700 border-green-200' : 'bg-muted text-muted-foreground border-border'}`}
                            >
                              {m.paid ? '✓' : '○'} {m.label}
                            </span>
                          ))}
                        </div>
                      )}

                      {sigAttachments.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {attachments.map((a, originalIdx) => {
                            if (!a.requiresSignature) return null;
                            const statusKey = `${inv.id}:${originalIdx}`;
                            const sigStatus = a.signedAt ? "signed" : (signingStatuses?.[statusKey]?.status ?? "unsigned");
                            return (
                              <span
                                key={originalIdx}
                                className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full font-medium border ${sigStatus === 'signed' ? 'bg-green-50 text-green-700 border-green-200' : sigStatus === 'pending' ? 'bg-blue-50 text-blue-700 border-blue-300' : 'bg-muted text-muted-foreground border-border'}`}
                              >
                                {sigStatus === 'signed' ? <><CheckCircle className="h-3 w-3" /> Signed</> : sigStatus === 'pending' ? <><Send className="h-3 w-3" /> Sent</> : <><Clock className="h-3 w-3" /> Unsigned</>}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {attachments.length > 0 && (
                        <p className="text-[11px] text-muted-foreground flex items-center gap-1">
                          <Paperclip className="h-3 w-3" /> {attachments.length} document{attachments.length === 1 ? "" : "s"}
                        </p>
                      )}

                      <div className="flex items-center justify-between pt-2 border-t border-border/30">
                        <div className="flex items-center gap-2">
                          {stage && (
                            <Badge variant="outline" className="text-[10px] px-1.5 py-0 flex items-center gap-1">
                              <span className={`h-1.5 w-1.5 rounded-full ${stage.color}`} />
                              {stage.label}
                            </Badge>
                          )}
                          <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                            <Clock className="h-3 w-3" />
                            <span>{age === 0 ? "Today" : `${age}d ago`}</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] text-muted-foreground">{t("invoices.clientPaid")}</span>
                            <button
                              onClick={(e) => { e.stopPropagation(); handleTogglePaid(inv.id, inv.status); }}
                              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${inv.status === 'paid' ? 'bg-green-500' : 'bg-muted border border-border'}`}
                              title={inv.status === 'paid' ? t("invoices.markUnpaid") : t("invoices.markPaid")}
                            >
                              <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${inv.status === 'paid' ? 'translate-x-5' : 'translate-x-0.5'}`} />
                            </button>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] text-muted-foreground">{t("invoices.contractorPaid")}</span>
                            <button
                              onClick={(e) => { e.stopPropagation(); handleToggleContractorPaid(inv.id, !!inv.contractorPaidOut); }}
                              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${inv.contractorPaidOut ? 'bg-blue-500' : 'bg-muted border border-border'}`}
                              title={t("invoices.contractorPaid")}
                            >
                              <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${inv.contractorPaidOut ? 'translate-x-5' : 'translate-x-0.5'}`} />
                            </button>
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>
      )}

      {/* Import Document Dialog */}
      <Dialog open={importOpen} onOpenChange={(open) => { if (!open && !importing) setImportOpen(false); }}>
        <DialogContent className="sm:max-w-[480px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-xl font-display flex items-center gap-2">
              <FileUp className="h-5 w-5 text-primary" /> {t("invoices.importDocument")}
            </DialogTitle>
            <p className="text-sm text-muted-foreground mt-1">{t("invoices.importDesc")}</p>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto min-h-0 flex-1">
            <div>
              <Label className="mb-2 block">{t("invoices.invoiceLabel")} *</Label>
              <Select value={importInvoiceId} onValueChange={setImportInvoiceId}>
                <SelectTrigger className="rounded-xl">
                  <SelectValue placeholder={t("invoices.chooseInvoice")} />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {(invoices ?? []).map((inv) => (
                    <SelectItem key={inv.id} value={String(inv.id)}>
                      #{inv.invoiceNumber} — {inv.title} {inv.clientName ? `(${inv.clientName})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label className="mb-2 block">{t("invoices.fileLabel")} *</Label>
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileSelect}
                accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt,.csv"
                className="hidden"
              />
              {importFile ? (
                <div className="flex items-center justify-between gap-2 p-3 rounded-xl border border-border bg-muted/30">
                  <div className="flex items-center gap-2 min-w-0">
                    <Paperclip className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="text-sm truncate">{importFile.name}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => { setImportFile(null); if (fileInputRef.current) fileInputRef.current.value = ""; }}
                    className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive shrink-0"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full rounded-xl gap-2"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="h-4 w-4" /> {t("invoices.chooseFile")}
                </Button>
              )}
            </div>

            {importFile && (
              <div>
                <Label className="mb-2 block">{t("invoices.fileName")} *</Label>
                <Input
                  value={importFileName}
                  onChange={(e) => setImportFileName(e.target.value)}
                  placeholder={t("invoices.fileNamePlaceholder")}
                  className="rounded-xl"
                />
              </div>
            )}

            <div>
              <Label className="mb-2 block">{t("form.category")}</Label>
              <Select value={importCategory} onValueChange={setImportCategory}>
                <SelectTrigger className="rounded-xl">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DOC_CATEGORIES.map((c) => (
                    <SelectItem key={c} value={c}>{t("invoices.docCat." + c)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {!importInvoiceId && (
              <p className="text-xs text-muted-foreground flex items-center gap-1">
                <AlertCircle className="h-3 w-3" /> {t("invoices.selectInvoiceHint")}
              </p>
            )}
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={() => setImportOpen(false)} className="rounded-xl" disabled={importing}>{t("common.cancel")}</Button>
            <Button
              disabled={importing || !importFile || !importInvoiceId || !importFileName.trim()}
              onClick={handleImport}
              className="rounded-xl bg-primary"
            >
              {importing ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Upload className="h-4 w-4 mr-1" />}
              {t("btn.upload")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Send for Signature Dialog */}
      <Dialog open={!!signForState} onOpenChange={open => !open && setSignForState(null)}>
        <DialogContent className="sm:max-w-[440px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-xl font-display flex items-center gap-2">
              <PenLine className="h-5 w-5 text-primary" /> {t("invoices.sendForSignature")}
            </DialogTitle>
            <p className="text-sm text-muted-foreground mt-1">
              {t("invoices.sendSigningFor")} <span className="font-medium">"{signForState?.attachmentName}"</span>.
            </p>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto min-h-0 flex-1">
            <div>
              <label className="text-sm font-medium mb-2 block">{t("invoices.sendVia")}</label>
              <div className="flex gap-2">
                {(["email", "sms", "both"] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setSignForState(s => s ? { ...s, via: v } : s)}
                    className={`flex-1 py-2 px-3 rounded-lg border text-sm font-medium transition-all capitalize ${signForState?.via === v ? "bg-primary text-primary-foreground border-primary" : "border-border hover:border-primary/50 bg-background"}`}
                  >
                    {v === "both" ? t("invoices.emailAndSms") : v.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs text-muted-foreground bg-muted/40 rounded-lg p-3">
              {t("invoices.signingLinkHint")}
            </p>
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={() => setSignForState(null)} className="rounded-xl">{t("common.cancel")}</Button>
            <Button
              disabled={sendingSignature}
              onClick={handleSendForSignature}
              className="rounded-xl bg-primary"
            >
              {sendingSignature ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Send className="h-4 w-4 mr-1" />}
              {t("invoices.sendSigningLink")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Invoice Dialog */}
      <Dialog open={!!editingInvoice} onOpenChange={open => { if (!open && !savingInvoice) closeEditInvoice(); }}>
        <DialogContent className="sm:max-w-[640px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl max-h-[90vh] flex flex-col">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-xl font-display flex items-center gap-2">
              <Pencil className="h-5 w-5 text-primary" /> {t("invoices.editInvoice")}
            </DialogTitle>
            <p className="text-sm text-muted-foreground mt-1">
              {editingInvoice ? `#${editingInvoice.invoiceNumber}` : ""}
            </p>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto">
            <div>
              <Label className="mb-2 block">{t("invoices.title")} *</Label>
              <Input
                value={invoiceForm.title}
                onChange={e => setInvoiceForm(f => ({ ...f, title: e.target.value }))}
                className="rounded-xl"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label className="mb-2 block">{t("invoices.dueDate")}</Label>
                <Input
                  type="date"
                  value={invoiceForm.dueDate}
                  onChange={e => setInvoiceForm(f => ({ ...f, dueDate: e.target.value }))}
                  className="rounded-xl"
                />
              </div>
              <div>
                <Label className="mb-2 block">{t("invoices.taxRate")}</Label>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={invoiceForm.taxRate}
                  onChange={e => setInvoiceForm(f => ({ ...f, taxRate: e.target.value }))}
                  className="rounded-xl"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <Label>{t("invoices.lineItems")}</Label>
                <Button type="button" size="sm" variant="outline" className="rounded-xl gap-1" onClick={addLineItem}>
                  <Plus className="h-3.5 w-3.5" /> {t("invoices.addItem")}
                </Button>
              </div>
              <div className="space-y-2">
                {invoiceForm.lineItems.map((li, idx) => (
                  <div key={idx} className="grid grid-cols-[1fr_80px_100px_36px] gap-2 items-center">
                    <Input
                      placeholder={t("form.description")}
                      value={li.description}
                      onChange={e => updateLineItem(idx, { description: e.target.value })}
                      className="rounded-xl"
                    />
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder={t("invoices.qtyPlaceholder")}
                      value={li.quantity}
                      onChange={e => updateLineItem(idx, { quantity: e.target.value })}
                      className="rounded-xl text-right"
                    />
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder={t("invoices.pricePlaceholder")}
                      value={li.unitPrice}
                      onChange={e => updateLineItem(idx, { unitPrice: e.target.value })}
                      className="rounded-xl text-right"
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-9 w-9 text-muted-foreground hover:text-destructive"
                      disabled={invoiceForm.lineItems.length <= 1}
                      onClick={() => removeLineItem(idx)}
                      title={t("invoices.removeLineItem")}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <Label className="mb-2 block">{t("common.notes")}</Label>
              <Textarea
                value={invoiceForm.notes}
                onChange={e => setInvoiceForm(f => ({ ...f, notes: e.target.value }))}
                className="rounded-xl min-h-[80px] resize-y"
                placeholder={t("invoices.notesPlaceholder")}
              />
            </div>
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={closeEditInvoice} className="rounded-xl" disabled={savingInvoice}>{t("common.cancel")}</Button>
            <Button
              disabled={savingInvoice}
              onClick={handleSaveInvoice}
              className="rounded-xl bg-primary"
            >
              {savingInvoice ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
              {t("btn.saveChanges")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={invoiceConflictOpen} onOpenChange={setInvoiceConflictOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("invoices.conflictTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("invoices.conflictDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction
              disabled={reloadingInvoice}
              onClick={async (e) => {
                e.preventDefault();
                setReloadingInvoice(true);
                try {
                  await queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
                } finally {
                  setReloadingInvoice(false);
                  setInvoiceConflictOpen(false);
                  closeEditInvoice();
                }
              }}
            >
              {reloadingInvoice ? t("invoices.reloading") : t("invoices.reloadLatest")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Deposit Allocation Dialog */}
      <Dialog open={!!allocationInvoiceId} onOpenChange={open => !open && setAllocationInvoiceId(null)}>
        <DialogContent className="sm:max-w-[480px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-xl font-display flex items-center gap-2">
              <PieChart className="h-5 w-5 text-primary" /> {t("invoices.depositAllocation")}
            </DialogTitle>
            <p className="text-sm text-muted-foreground mt-1">{t("invoices.depositAllocationDesc")}</p>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto min-h-0 flex-1">
            {(["profitPct", "overheadPct", "materialsPct", "laborPct", "taxPct"] as const).map(field => {
              const labels: Record<string, string> = { profitPct: t("wd.cat.profit"), overheadPct: t("wd.cat.overhead"), materialsPct: t("wd.cat.materials"), laborPct: t("wd.cat.labor"), taxPct: t("wd.cat.tax") };
              const colors: Record<string, string> = { profitPct: "text-green-700", overheadPct: "text-purple-700", materialsPct: "text-blue-700", laborPct: "text-red-900", taxPct: "text-red-700" };
              return (
                <div key={field} className="flex items-center gap-3">
                  <span className={`text-sm font-medium w-24 shrink-0 ${colors[field]}`}>{labels[field]}</span>
                  <Input
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    value={allocForm[field]}
                    onChange={e => setAllocForm(f => ({ ...f, [field]: e.target.value }))}
                    className="bg-background rounded-xl h-9 text-right"
                  />
                  <span className="text-sm text-muted-foreground shrink-0">%</span>
                </div>
              );
            })}
            <div className={`flex justify-between items-center pt-3 border-t border-border/50 font-semibold ${Math.abs(allocTotal - 100) > 0.1 && allocTotal > 0 ? "text-destructive" : "text-foreground"}`}>
              <span>{t("invoices.total")}</span>
              <span>{allocTotal.toFixed(1)}%</span>
            </div>
            {Math.abs(allocTotal - 100) > 0.1 && allocTotal > 0 && (
              <p className="text-xs text-destructive">{t("invoices.mustTotal100")}</p>
            )}
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={() => setAllocationInvoiceId(null)} className="rounded-xl">{t("common.cancel")}</Button>
            <Button
              disabled={saveAllocationMutation.isPending || (allocTotal > 0 && Math.abs(allocTotal - 100) > 0.1)}
              onClick={() => saveAllocationMutation.mutate(allocForm)}
              className="rounded-xl bg-primary"
            >
              {saveAllocationMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
              {t("invoices.saveAllocation")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </motion.div>
  );
}
