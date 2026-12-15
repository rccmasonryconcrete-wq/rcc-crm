import { useState, useEffect, useRef, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useSearch } from "wouter";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Plus, MoreHorizontal, Pencil, Trash2, RefreshCw, Copy, UserCog, Check, CheckCircle, XCircle, Clock, Mail, User, Upload, FileText, ExternalLink, Loader2, AlertTriangle, Lock } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { useAuthContext } from "@/components/auth-provider";
import { openServerDoc } from "@/lib/open-server-doc";
import { motion } from "framer-motion";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function formatPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  const d = digits.startsWith("1") ? digits.slice(1) : digits;
  if (d.length === 0) return "";
  if (d.length <= 3) return `+1 (${d}`;
  if (d.length <= 6) return `+1 (${d.slice(0, 3)}) ${d.slice(3)}`;
  return `+1 (${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6, 10)}`;
}

type WorkerRole = "member" | "foreman" | "project_manager";

type Classification = "w2" | "1099";

interface Worker {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  token: string;
  status: string;
  role: WorkerRole;
  classification: Classification;
  hourlyRate: string | null;
  federalWithholdingPercent: string | null;
  taxFormDriveFileId: string | null;
  taxFormFileName: string | null;
  taxFormMimeType: string | null;
  taxFormKind: "w4" | "w9" | null;
  taxFormUploadedAt: string | null;
  defaultWorkClassification: string | null;
  ssnLastFour: string | null;
  createdAt: string;
}

const ROLE_OPTIONS: { value: WorkerRole; labelKey: string }[] = [
  { value: "member", labelKey: "common.role.member" },
  { value: "foreman", labelKey: "common.role.foreman" },
  { value: "project_manager", labelKey: "common.role.project_manager" },
];

function roleLabelKey(role: WorkerRole | string | null | undefined): string {
  return ROLE_OPTIONS.find(o => o.value === role)?.labelKey ?? "common.role.member";
}

function roleBadgeClass(role: WorkerRole | string | null | undefined): string {
  switch (role) {
    case "project_manager":
      return "bg-purple-500/10 text-purple-700 border-purple-200";
    case "foreman":
      return "bg-amber-500/10 text-amber-700 border-amber-200";
    default:
      return "bg-slate-500/10 text-slate-700 border-slate-200";
  }
}

interface Application {
  id: number;
  email: string;
  fullName: string;
  status: string;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

function workerPortalUrl(token: string) {
  return `${window.location.origin}${BASE}/worker-portal?token=${token}`;
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    ...options,
    credentials: "include",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

function ApplicationsTab() {
  const { t, formatDate } = useLocaleFormatters();
  const [applications, setApplications] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<number | null>(null);
  const [denyNotes, setDenyNotes] = useState<Record<number, string>>({});
  const [showDenyInput, setShowDenyInput] = useState<number | null>(null);

  const fetchApplications = async () => {
    try {
      const data = await apiFetch("/applications") as Application[];
      setApplications(data);
    } catch (err) {
      console.error("Failed to fetch applications:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchApplications();
  }, []);

  const handleAction = async (id: number, status: "approved" | "denied") => {
    setActionLoading(id);
    try {
      await apiFetch(`/applications/${id}`, {
        method: "PUT",
        body: JSON.stringify({ status, notes: denyNotes[id] || "" }),
      });
      await fetchApplications();
      setShowDenyInput(null);
    } catch (err) {
      console.error("Failed to update application:", err);
    } finally {
      setActionLoading(null);
    }
  };

  const pending = applications.filter(a => a.status === "pending");
  const processed = applications.filter(a => a.status !== "pending");

  const statusIcon = (status: string) => {
    switch (status) {
      case "approved": return <CheckCircle className="h-4 w-4 text-green-500" />;
      case "denied": return <XCircle className="h-4 w-4 text-red-500" />;
      default: return <Clock className="h-4 w-4 text-red-900" />;
    }
  };

  const statusBadge = (status: string) => {
    const styles: Record<string, string> = {
      pending: "bg-red-100 text-red-900",
      approved: "bg-green-100 text-green-800",
      denied: "bg-red-100 text-red-800",
    };
    const labelKey = status === "approved"
      ? "workers.app.status.approved"
      : status === "denied"
        ? "workers.app.status.denied"
        : "workers.app.status.pending";
    return (
      <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium ${styles[status] || styles.pending}`}>
        {statusIcon(status)}
        {t(labelKey)}
      </span>
    );
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div>
      {pending.length > 0 && (
        <div className="mb-8">
          <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <Clock className="h-5 w-5 text-red-900" />
            {t("workers.app.pendingTitle", { n: pending.length })}
          </h2>
          <div className="space-y-3">
            {pending.map((app) => (
              <div key={app.id} className="bg-card border rounded-xl p-5 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <User className="h-4 w-4 text-muted-foreground" />
                      <span className="font-medium text-foreground">{app.fullName}</span>
                    </div>
                    <div className="flex items-center gap-2 mb-2">
                      <Mail className="h-4 w-4 text-muted-foreground" />
                      <span className="text-sm text-muted-foreground">{app.email}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("workers.app.applied", {
                        date: formatDate(app.createdAt, {
                          month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
                        }),
                      })}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {showDenyInput === app.id ? (
                      <div className="flex items-center gap-2">
                        <Input
                          placeholder={t("workers.app.reasonPlaceholder")}
                          value={denyNotes[app.id] || ""}
                          onChange={(e) => setDenyNotes({ ...denyNotes, [app.id]: e.target.value })}
                          className="w-48 h-9 text-sm"
                        />
                        <Button
                          variant="destructive"
                          size="sm"
                          onClick={() => handleAction(app.id, "denied")}
                          disabled={actionLoading === app.id}
                        >
                          {t("workers.app.confirmDeny")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setShowDenyInput(null)}
                        >
                          {t("common.cancel")}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          onClick={() => handleAction(app.id, "approved")}
                          disabled={actionLoading === app.id}
                          className="bg-green-600 hover:bg-green-700"
                        >
                          <CheckCircle className="h-4 w-4 mr-1" />
                          {t("workers.app.approve")}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setShowDenyInput(app.id)}
                          disabled={actionLoading === app.id}
                          className="text-red-600 border-red-200 hover:bg-red-50"
                        >
                          <XCircle className="h-4 w-4 mr-1" />
                          {t("workers.app.deny")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {processed.length > 0 && (
        <div>
          <h2 className="text-lg font-semibold mb-4">{t("workers.app.processedTitle", { n: processed.length })}</h2>
          <div className="space-y-2">
            {processed.map((app) => (
              <div key={app.id} className="bg-card border rounded-xl p-4 shadow-sm">
                <div className="flex items-center gap-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-3 mb-1">
                      <span className="font-medium text-foreground">{app.fullName}</span>
                      {statusBadge(app.status)}
                    </div>
                    <div className="flex items-center gap-4 text-sm text-muted-foreground">
                      <span>{app.email}</span>
                      <span>
                        {formatDate(app.updatedAt, {
                          month: "short", day: "numeric", year: "numeric",
                        })}
                      </span>
                    </div>
                    {app.notes && <p className="text-xs text-muted-foreground mt-1">{t("workers.app.notes", { notes: app.notes })}</p>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {applications.length === 0 && (
        <div className="text-center py-16 text-muted-foreground">
          <User className="h-12 w-12 mx-auto mb-4 opacity-30" />
          <p className="text-lg font-medium">{t("workers.app.empty")}</p>
          <p className="text-sm">{t("workers.app.emptyHint")}</p>
        </div>
      )}
    </div>
  );
}

type TaxFormFields = Pick<Worker,
  "taxFormDriveFileId" | "taxFormFileName" | "taxFormMimeType" | "taxFormKind" | "taxFormUploadedAt">;

function TaxFormSection({
  worker,
  classification,
  onChanged,
  onWorkerUpdated,
}: {
  worker: Worker;
  classification: Classification | "";
  onChanged: () => void;
  // Patches the in-memory editingWorker so the dialog reflects the new
  // upload/remove state immediately without waiting for refetch + reopen.
  onWorkerUpdated: (patch: TaxFormFields) => void;
}) {
  const { t, formatDate } = useLocaleFormatters();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [viewing, setViewing] = useState(false);

  // Button copy + disabled state depend on classification per spec:
  //   - "w2"  → "Upload W-4"
  //   - "1099" → "Upload W-9"
  //   - unset → generic "Upload tax form", disabled with hint
  const disabled = !classification;
  const formLabel = classification === "1099"
    ? "W-9"
    : classification === "w2"
      ? "W-4"
      : null;
  const uploadCopy = formLabel ? t("workers.tax.upload", { form: formLabel }) : t("workers.tax.uploadGeneric");
  const hasForm = !!worker.taxFormDriveFileId;

  const handleSelect = () => fileInputRef.current?.click();

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`${BASE}/api/workers/${worker.id}/tax-form/upload`, {
        method: "POST",
        body: fd,
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `Upload failed (${res.status})`);
      }
      const updated = await res.json() as TaxFormFields;
      // Patch the in-memory worker so the dialog updates without
      // waiting for the (also-triggered) workers refetch.
      onWorkerUpdated(updated);
      toast({ title: t("workers.tax.uploadedToast", { form: formLabel ?? t("workers.tax.label") }) });
      onChanged();
    } catch (err) {
      toast({
        title: t("workers.tax.uploadFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleRemove = async () => {
    if (!hasForm) return;
    setRemoving(true);
    try {
      const res = await fetch(`${BASE}/api/workers/${worker.id}/tax-form`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `Remove failed (${res.status})`);
      }
      onWorkerUpdated({
        taxFormDriveFileId: null,
        taxFormFileName: null,
        taxFormMimeType: null,
        taxFormKind: null,
        taxFormUploadedAt: null,
      });
      toast({ title: t("workers.tax.removed") });
      onChanged();
    } catch (err) {
      toast({
        title: t("workers.tax.removeFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setRemoving(false);
    }
  };

  const viewUrl = worker.taxFormDriveFileId
    ? `${BASE}/api/drive/files/${worker.taxFormDriveFileId}`
    : null;

  // Fetch the file with the admin's session cookie rather than relying on
  // a raw <a> navigation. A plain anchor opens a new tab / external PWA
  // browser that may not carry the session, which made the streaming
  // endpoint clear the stale cookie (logging the admin out) and serve the
  // SPA's 404 page. openServerDoc fetches in-context so auth is guaranteed
  // and a missing file surfaces as a toast.
  const handleView = async () => {
    if (!viewUrl || viewing) return;
    setViewing(true);
    try {
      const result = await openServerDoc({
        url: viewUrl,
        fileName: worker.taxFormFileName,
        fetchInit: { credentials: "include" },
      });
      if (!result.ok) {
        toast({
          title: t("workers.tax.viewFailed"),
          description: result.message,
          variant: "destructive",
        });
      }
    } finally {
      setViewing(false);
    }
  };
  const uploadedDate = worker.taxFormUploadedAt
    ? formatDate(worker.taxFormUploadedAt)
    : null;

  return (
    <div className="space-y-2">
      <label className="text-sm font-medium">{t("workers.tax.label")}</label>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,image/png,image/jpeg"
        className="hidden"
        onChange={handleUpload}
      />
      {hasForm ? (
        <div className="rounded-xl border border-border/50 bg-muted/30 p-3 space-y-2">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium truncate">{worker.taxFormFileName}</div>
              <div className="text-xs text-muted-foreground">
                {(worker.taxFormKind === "w9" ? "W-9" : "W-4")}
                {uploadedDate ? ` • ${t("workers.tax.uploadedOn", { date: uploadedDate })}` : ""}
              </div>
            </div>
            {viewUrl && (
              <button
                type="button"
                onClick={handleView}
                disabled={viewing}
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline shrink-0 disabled:opacity-60"
              >
                {t("btn.view")}{" "}
                {viewing ? <Loader2 className="h-3 w-3 animate-spin" /> : <ExternalLink className="h-3 w-3" />}
              </button>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || uploading || removing}
              onClick={handleSelect}
              className="rounded-lg"
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Upload className="h-3.5 w-3.5 mr-1.5" />}
              {t("workers.tax.replace")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={removing || uploading}
              onClick={handleRemove}
              className="rounded-lg text-destructive hover:text-destructive"
            >
              {removing ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5 mr-1.5" />}
              {t("workers.remove")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <Button
            type="button"
            variant="outline"
            disabled={disabled || uploading}
            onClick={handleSelect}
            className="rounded-xl h-11 w-full justify-start"
          >
            {uploading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
            {uploadCopy}
          </Button>
          {disabled && (
            <p className="text-xs text-muted-foreground">{t("workers.tax.setClassHint")}</p>
          )}
          <p className="text-xs text-muted-foreground">{t("workers.tax.fileHint")}</p>
        </div>
      )}
    </div>
  );
}

function WorkersTab() {
  const t = useT();
  const { verifiedPortal } = useAuthContext();
  // Belt-and-suspenders: the /workers route is already admin-gated at the
  // router level, but the tax form UI also hides itself for non-admins so
  // a regression in route guarding can't accidentally expose it.
  const isAdmin = verifiedPortal === "admin";
  // The admin dashboard's "Missing tax forms" tile links here with
  // `?filter=missing-tax-form` so the page can scope the table down to
  // just the offending workers. Anything else (or no query) shows the
  // full list as usual.
  const searchString = useSearch();
  const filter = useMemo(() => {
    const params = new URLSearchParams(searchString);
    return params.get("filter");
  }, [searchString]);
  const missingTaxFormFilter = filter === "missing-tax-form";
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingWorker, setEditingWorker] = useState<Worker | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  // One-time setup code just issued for a worker (create or credential
  // reset). Rendered in a dialog exactly once; the server only stores a hash.
  const [issuedCode, setIssuedCode] = useState<{ name: string; code: string } | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [form, setForm] = useState<{
    name: string;
    email: string;
    phone: string;
    status: string;
    role: WorkerRole;
    // "" represents an unset classification — the worker hasn't been
    // categorized yet, so we can't yet know whether they need a W-4 or
    // a W-9. The tax form section uses this to surface a disabled
    // "Upload tax form" button with an inline hint.
    classification: Classification | "";
    hourlyRate: string;
    federalWithholdingPercent: string;
  }>({
    name: "",
    email: "",
    phone: "",
    status: "active",
    role: "member",
    classification: "",
    hourlyRate: "",
    federalWithholdingPercent: "",
  });
  const { toast } = useToast();

  // Default work classification (certified payroll) is saved via its own
  // admin-only endpoint rather than the general worker PUT, so it gets a
  // small inline save control in the edit dialog.
  const [workClassification, setWorkClassification] = useState("");
  const [ssnLastFour, setSsnLastFour] = useState("");

  const { data: workers, isLoading, refetch } = useQuery<Worker[]>({
    queryKey: ["workers"],
    queryFn: () => apiFetch("/workers"),
  });

  // Helper shared with the row renderer so the badge and the filter use
  // identical rules and the dashboard tile's count can never disagree
  // with what's visible on screen.
  function isMissingTaxForm(w: Worker): boolean {
    if (!isAdmin) return false;
    // Match the dashboard tile's metric exactly: only active workers
    // count. Inactive/terminated workers don't need a current tax form,
    // so surfacing them here would make the filtered list disagree
    // with the count the admin clicked through from.
    if (w.status !== "active") return false;
    const expectedKind: "w4" | "w9" | null =
      w.classification === "w2" ? "w4"
      : w.classification === "1099" ? "w9"
      : null;
    if (!expectedKind) return false;
    return !w.taxFormDriveFileId || w.taxFormKind !== expectedKind;
  }

  const visibleWorkers = useMemo(() => {
    if (!workers) return workers;
    if (missingTaxFormFilter) return workers.filter(isMissingTaxForm);
    return workers;
  }, [workers, missingTaxFormFilter, isAdmin]);

  const createMutation = useMutation({
    mutationFn: (data: typeof form) => apiFetch("/workers", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: (created: Worker & { setupCode?: string }) => {
      refetch();
      toast({ title: t("workers.created") });
      closeDialog();
      // Show the one-time setup code — it is never retrievable again.
      if (created?.setupCode) setIssuedCode({ name: created.name, code: created.setupCode });
    },
    onError: (err: Error) => toast({ title: t("workers.failedCreate"), description: err.message, variant: "destructive" }),
  });

  const resetSetupCodeMutation = useMutation({
    mutationFn: (w: Worker) => apiFetch(`/workers/${w.id}/reset-setup-code`, { method: "POST" }),
    onSuccess: (data: { setupCode: string }, w) => {
      refetch();
      setIssuedCode({ name: w.name, code: data.setupCode });
    },
    onError: (err: Error) => toast({ title: t("workers.failedReset"), description: err.message, variant: "destructive" }),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: Partial<typeof form> }) =>
      apiFetch(`/workers/${id}`, { method: "PUT", body: JSON.stringify(data) }),
    onSuccess: () => { refetch(); toast({ title: t("workers.updated") }); closeDialog(); },
    onError: (err: Error) => toast({ title: t("workers.failedUpdate"), description: err.message, variant: "destructive" }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/workers/${id}`, { method: "DELETE" }),
    onSuccess: () => { refetch(); toast({ title: t("workers.removed") }); },
    onError: (err: Error) => toast({ title: t("status.failedToDelete"), description: err.message, variant: "destructive" }),
  });

  const resetTokenMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/workers/${id}/reset-token`, { method: "POST" }),
    onSuccess: () => { refetch(); toast({ title: t("workers.portalLinkRegenerated") }); },
    onError: (err: Error) => toast({ title: t("workers.failedReset"), description: err.message, variant: "destructive" }),
  });

  const saveWorkClassMutation = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/certified-payroll/workers/${id}/classification`, {
        method: "PUT",
        body: JSON.stringify({
          defaultWorkClassification: workClassification.trim() || null,
          ssnLastFour: ssnLastFour.trim() || null,
        }),
      }),
    onSuccess: () => { refetch(); toast({ title: t("certifiedPayroll.worker.classificationSaved") }); },
    onError: (err: Error) => toast({ title: t("certifiedPayroll.worker.classificationSaveFailed"), description: err.message, variant: "destructive" }),
  });

  const openCreate = () => {
    setEditingWorker(null);
    setForm({
      name: "", email: "", phone: "", status: "active", role: "member",
      classification: "", hourlyRate: "", federalWithholdingPercent: "",
    });
    setWorkClassification("");
    setSsnLastFour("");
    setIsDialogOpen(true);
  };

  const openEdit = (w: Worker) => {
    setEditingWorker(w);
    setWorkClassification(w.defaultWorkClassification ?? "");
    setSsnLastFour(w.ssnLastFour ?? "");
    setForm({
      name: w.name,
      email: w.email,
      phone: w.phone ? formatPhone(w.phone) : "",
      status: w.status,
      role: (w.role ?? "member") as WorkerRole,
      // Preserve unset classification when present so the tax-form section's
      // "Upload tax form" disabled state surfaces correctly.
      classification: (w.classification ?? "") as Classification | "",
      hourlyRate: w.hourlyRate ?? "",
      federalWithholdingPercent: w.federalWithholdingPercent ?? "",
    });
    setIsDialogOpen(true);
  };

  const closeDialog = () => { setIsDialogOpen(false); setEditingWorker(null); };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (editingWorker) {
      const updates: Partial<typeof form> = {
        name: form.name,
        email: form.email,
        phone: form.phone,
        status: form.status,
        role: form.role,
        hourlyRate: form.hourlyRate,
        federalWithholdingPercent: form.federalWithholdingPercent,
      };
      // Only forward classification when the admin actually picked one;
      // an empty string would be rejected by the API zod schema.
      if (form.classification) updates.classification = form.classification;
      updateMutation.mutate({ id: editingWorker.id, data: updates });
    } else {
      // Backend requires a classification on create. The select also marks
      // itself required so the browser blocks submit, but be defensive.
      if (!form.classification) {
        toast({ title: t("workers.selectClassRequired"), variant: "destructive" });
        return;
      }
      createMutation.mutate({ ...form, classification: form.classification });
    }
  };

  const copyLink = (w: Worker) => {
    navigator.clipboard.writeText(workerPortalUrl(w.token));
    setCopiedId(w.id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  return (
    <>
      <div className="flex justify-between items-center mb-4 gap-3 flex-wrap">
        {missingTaxFormFilter ? (
          <div className="flex items-center gap-2 text-sm">
            <Badge
              variant="outline"
              className="bg-amber-500/10 text-amber-700 border-amber-200 gap-1"
              data-testid="badge-active-filter-missing-tax-form"
            >
              <AlertTriangle className="h-3 w-3" />
              {t("workers.filter.showing")}
            </Badge>
            <a
              href={`${BASE}/workers`}
              className="text-xs text-muted-foreground underline hover:text-foreground"
              data-testid="link-clear-tax-form-filter"
            >
              {t("workers.filter.clear")}
            </a>
          </div>
        ) : <div />}
        <Button onClick={openCreate} className="bg-primary hover:bg-primary/90 text-white shadow-lg shadow-primary/20 rounded-xl transition-all">
          <Plus className="mr-2 h-4 w-4" /> {t("workers.add")}
        </Button>
      </div>

      <div
        id="missing-tax-forms"
        data-testid="workers-table-card"
        className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden"
      >
        <div className="overflow-x-auto">
          <Table className="min-w-[720px]">
            <TableHeader className="bg-muted/30">
              <TableRow className="hover:bg-transparent border-border/50">
                <TableHead className="font-semibold text-foreground py-4">{t("workers.col.worker")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("workers.col.contact")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("workers.role")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("table.status")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("workers.col.portalLink")}</TableHead>
                <TableHead className="font-semibold text-foreground text-right w-[80px]">{t("table.actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                Array(3).fill(0).map((_, i) => (
                  <TableRow key={i}>
                    <TableCell><Skeleton className="h-10 w-40" /></TableCell>
                    <TableCell><Skeleton className="h-6 w-40" /></TableCell>
                    <TableCell><Skeleton className="h-6 w-24 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-6 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-8 w-32" /></TableCell>
                    <TableCell><Skeleton className="h-8 w-8 ml-auto" /></TableCell>
                  </TableRow>
                ))
              ) : !visibleWorkers?.length ? (
                <TableRow>
                  <TableCell colSpan={6} className="h-32 text-center text-muted-foreground">
                    {missingTaxFormFilter
                      ? t("workers.empty.missingNone")
                      : t("workers.empty.none")}
                  </TableCell>
                </TableRow>
              ) : visibleWorkers.map(w => {
                // Show a "Missing W-4/W-9" badge when the worker has a
                // classification set but no tax form on file. Until a
                // classification is set we don't yet know which form
                // applies, so we stay quiet to avoid nagging admins
                // about workers they haven't categorized yet.
                // taxForm fields are only populated for admin callers
                // (see GET /workers), so this never lights up for
                // foreman/PM portal users. Reuses isMissingTaxForm so
                // the badge, the filter, and the dashboard tile count
                // all agree.
                const expectedFormLabel: string | null =
                  w.classification === "w2" ? "W-4"
                  : w.classification === "1099" ? "W-9"
                  : null;
                const missingTaxForm = isMissingTaxForm(w);
                return (
                <TableRow key={w.id} className="hover:bg-muted/20 border-border/50 transition-colors group">
                  <TableCell className="py-4">
                    <div className="flex items-center gap-3 flex-wrap">
                      <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center">
                        <UserCog className="h-4 w-4 text-primary" />
                      </div>
                      <span className="font-semibold text-foreground">{w.name}</span>
                      {missingTaxForm && (
                        <Badge
                          variant="outline"
                          className="bg-amber-500/10 text-amber-700 border-amber-200 gap-1"
                          title={t("workers.missingTooltip", { form: expectedFormLabel ?? "" })}
                          data-testid={`badge-missing-tax-form-${w.id}`}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          {t("workers.missing", { form: expectedFormLabel ?? "" })}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col">
                      <span className="text-muted-foreground text-sm">{w.email}</span>
                      {w.phone && <span className="text-muted-foreground text-xs">{formatPhone(w.phone)}</span>}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={roleBadgeClass(w.role)}>
                      {t(roleLabelKey(w.role))}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={w.status === "active" ? "bg-green-500/10 text-green-700 border-green-200" : "bg-muted text-muted-foreground"}>
                      {w.status === "active" ? t("pmWorkers.active") : t("pmWorkers.inactive")}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Button variant="outline" size="sm" className="rounded-lg text-xs gap-1.5" onClick={() => copyLink(w)}>
                      {copiedId === w.id ? <Check className="h-3 w-3 text-green-600" /> : <Copy className="h-3 w-3" />}
                      {copiedId === w.id ? t("btn.copied") : t("workers.copyPortalLink")}
                    </Button>
                  </TableCell>
                  <TableCell className="text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-8 w-8 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity">
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-44 rounded-xl">
                        <DropdownMenuItem onClick={() => openEdit(w)} className="cursor-pointer">
                          <Pencil className="mr-2 h-4 w-4" /> {t("workers.editChangePin")}
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => resetTokenMutation.mutate(w.id)} className="cursor-pointer">
                          <RefreshCw className="mr-2 h-4 w-4" /> {t("workers.regenerateLink")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => confirm(t("workers.confirmResetSetupCode")) && resetSetupCodeMutation.mutate(w)}
                          className="cursor-pointer"
                          data-testid={`menu-reset-setup-code-${w.id}`}
                        >
                          <Lock className="mr-2 h-4 w-4" /> {t("workers.resetSetupCode")}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={() => confirm(t("workers.confirmRemove")) && deleteMutation.mutate(w.id)} className="cursor-pointer text-destructive focus:text-destructive">
                          <Trash2 className="mr-2 h-4 w-4" /> {t("workers.remove")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="sm:max-w-[450px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-6 border-b border-border/50 shrink-0">
            <DialogTitle className="text-2xl font-display">{editingWorker ? t("workers.edit") : t("workers.add")}</DialogTitle>
          </div>
          <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1">
            <div className="p-6 space-y-4 overflow-y-auto min-h-0 flex-1">
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("workers.fullName")} *</label>
                <Input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="bg-background rounded-xl h-11" placeholder={t("workers.namePlaceholder")} required />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("form.email")} *</label>
                <Input type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} className="bg-background rounded-xl h-11" placeholder={t("workers.emailPlaceholder")} required />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("workers.phone")}</label>
                <Input type="tel" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: formatPhone(e.target.value) }))} className="bg-background rounded-xl h-11" placeholder={t("quote.phonePlaceholder")} />
              </div>
              {!editingWorker && (
                <p className="text-xs text-muted-foreground">{t("workers.setupCodeCreateHint")}</p>
              )}
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("workers.role")}</label>
                <select
                  value={form.role}
                  onChange={e => setForm(f => ({ ...f, role: e.target.value as WorkerRole }))}
                  className="w-full h-11 rounded-xl border border-input bg-background px-3 text-sm"
                >
                  {ROLE_OPTIONS.map(o => (
                    <option key={o.value} value={o.value}>{t(o.labelKey)}</option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  {t("workers.roleHint")}
                </p>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("workers.field.classification")}</label>
                <select
                  value={form.classification}
                  onChange={e => setForm(f => ({ ...f, classification: e.target.value as Classification | "" }))}
                  className="w-full h-11 rounded-xl border border-input bg-background px-3 text-sm"
                  required
                >
                  <option value="">{t("workers.selectClassification")}</option>
                  <option value="w2">{t("workers.field.classification.w2")}</option>
                  <option value="1099">{t("workers.field.classification.1099")}</option>
                </select>
              </div>
              {form.classification === "w2" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <label className="text-sm font-medium">{t("workers.field.hourlyRate")}</label>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      value={form.hourlyRate}
                      onChange={e => setForm(f => ({ ...f, hourlyRate: e.target.value }))}
                      className="bg-background rounded-xl h-11"
                      placeholder="25.00"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium">{t("workers.field.fedPct")}</label>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      max="50"
                      value={form.federalWithholdingPercent}
                      onChange={e => setForm(f => ({ ...f, federalWithholdingPercent: e.target.value }))}
                      className="bg-background rounded-xl h-11"
                      placeholder="10.00"
                    />
                  </div>
                  <p className="text-xs text-muted-foreground col-span-2">{t("workers.field.fedPct.hint")}</p>
                </div>
              )}
              {editingWorker && isAdmin && (
                <TaxFormSection
                  worker={editingWorker}
                  classification={form.classification}
                  onChanged={() => refetch()}
                  onWorkerUpdated={(patch) =>
                    setEditingWorker(prev => (prev ? { ...prev, ...patch } : prev))
                  }
                />
              )}
              {editingWorker && isAdmin && (
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("certifiedPayroll.worker.classificationLabel")}</label>
                  <Input
                    value={workClassification}
                    onChange={e => setWorkClassification(e.target.value)}
                    className="bg-background rounded-xl h-11"
                    placeholder={t("certifiedPayroll.worker.classificationPlaceholder")}
                    data-testid="input-worker-classification"
                  />
                  <label className="text-sm font-medium">{t("certifiedPayroll.worker.ssnLastFourLabel")}</label>
                  <div className="flex gap-2">
                    <Input
                      value={ssnLastFour}
                      onChange={e => setSsnLastFour(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      inputMode="numeric"
                      maxLength={4}
                      className="bg-background rounded-xl h-11"
                      placeholder={t("certifiedPayroll.worker.ssnLastFourPlaceholder")}
                      data-testid="input-worker-ssn-last-four"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="rounded-xl h-11 shrink-0"
                      onClick={() => saveWorkClassMutation.mutate(editingWorker.id)}
                      disabled={
                        saveWorkClassMutation.isPending ||
                        (workClassification.trim() === (editingWorker.defaultWorkClassification ?? "").trim() &&
                          ssnLastFour.trim() === (editingWorker.ssnLastFour ?? "").trim())
                      }
                      data-testid="button-save-worker-classification"
                    >
                      {saveWorkClassMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : t("certifiedPayroll.worker.saveClassification")}
                    </Button>
                  </div>
                </div>
              )}
              {editingWorker && (
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("table.status")}</label>
                  <select
                    value={form.status}
                    onChange={e => setForm(f => ({ ...f, status: e.target.value }))}
                    className="w-full h-11 rounded-xl border border-input bg-background px-3 text-sm"
                  >
                    <option value="active">{t("pmWorkers.active")}</option>
                    <option value="inactive">{t("pmWorkers.inactive")}</option>
                  </select>
                </div>
              )}
            </div>
            <DialogFooter className="p-6 border-t border-border/50 bg-background gap-2 shrink-0">
              <Button type="button" variant="outline" onClick={closeDialog} className="rounded-xl h-11">{t("common.cancel")}</Button>
              <Button type="submit" disabled={createMutation.isPending || updateMutation.isPending} className="rounded-xl h-11 bg-primary">
                {editingWorker ? t("btn.saveChanges") : t("workers.create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!issuedCode} onOpenChange={(open) => { if (!open) { setIssuedCode(null); setCodeCopied(false); } }}>
        <DialogContent className="sm:max-w-[420px] rounded-2xl border-border/50 shadow-2xl" data-testid="dialog-setup-code">
          <DialogTitle className="text-xl font-display">{t("workers.setupCodeTitle")}</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {t("workers.setupCodeDesc").replace("{name}", issuedCode?.name ?? "")}
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-xl bg-muted px-4 py-3 text-lg font-mono tracking-widest text-center select-all" data-testid="text-setup-code">
              {issuedCode?.code}
            </code>
            <Button
              variant="outline"
              size="icon"
              className="h-11 w-11 rounded-xl shrink-0"
              onClick={() => { navigator.clipboard.writeText(issuedCode?.code ?? ""); setCodeCopied(true); setTimeout(() => setCodeCopied(false), 1500); }}
              data-testid="button-copy-setup-code"
            >
              {codeCopied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{t("workers.setupCodeOnce")}</p>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default function Workers() {
  const t = useT();
  const [activeTab, setActiveTab] = useState<"workers" | "applications">("workers");

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader title={t("page.workers.title")} description={t("page.workers.desc")} />

      <div className="flex gap-1 mb-6 bg-muted/50 p-1 rounded-xl w-fit">
        <button
          onClick={() => setActiveTab("workers")}
          className={`px-5 py-2 rounded-lg text-sm font-medium transition-all ${
            activeTab === "workers"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <UserCog className="inline-block h-4 w-4 mr-1.5 -mt-0.5" />
          {t("workers.workers")}
        </button>
        <button
          onClick={() => setActiveTab("applications")}
          className={`px-5 py-2 rounded-lg text-sm font-medium transition-all ${
            activeTab === "applications"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <User className="inline-block h-4 w-4 mr-1.5 -mt-0.5" />
          {t("workers.applications")}
        </button>
      </div>

      {activeTab === "workers" ? <WorkersTab /> : <ApplicationsTab />}
    </motion.div>
  );
}
