import { useState, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { BookOpen, Receipt, DollarSign, Hammer, Wrench, TrendingUp, Landmark, Loader2, FileUp, Plus, Clock } from "lucide-react";
import { motion } from "framer-motion";
import { useToast } from "@/hooks/use-toast";
import { openServerDoc } from "@/lib/open-server-doc";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface Expense {
  id: number;
  jobId: number;
  jobTitle: string | null;
  clientName: string | null;
  workerId: number | null;
  workerName: string | null;
  category: string;
  description: string;
  amount: string;
  receiptObjectPath: string | null;
  receiptDriveFileId: string | null;
  date: string;
  notes: string | null;
  createdAt: string;
  // "payroll" rows are read-only entries synthesized from payroll_runs so the
  // Labor figure reflects what was actually paid to workers; "expense" (or
  // undefined) rows are hand-entered job expenses.
  source?: "expense" | "payroll";
  payrollClassification?: string | null;
}

interface BookkeepingData {
  expenses: Expense[];
  totals: Record<string, number>;
  // Clocked labor from the time clock (hours × worker rates, OT prorated).
  // Informational only — actual paid labor is the payroll rows above, so
  // this is intentionally NOT part of `totals` (no double counting).
  timesheetLabor?: {
    totalMinutes: number;
    totalHours: number;
    totalCost: number | null;
    costIncomplete: boolean;
    workerCount: number;
  } | null;
}

async function apiFetch(path: string, options?: RequestInit) {
  const headers = new Headers(options?.headers);
  // Only set JSON content-type for string bodies; FormData sets its own.
  if (options?.body && typeof options.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`${BASE}/api${path}`, { credentials: "include", ...options, headers });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

// Read a File as a base64 string WITHOUT the `data:...;base64,` prefix so the
// backend Anthropic document block gets the raw payload.
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.split(",")[1] ?? "");
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

interface ParsedTxn {
  date: string;
  description: string;
  amount: number;
  category?: "materials" | "labor" | "overhead";
}

const CATEGORY_CONFIG: Record<string, { labelKey: string; icon: React.ComponentType<{ className?: string }>; color: string }> = {
  materials: { labelKey: "wd.cat.materials", icon: Wrench, color: "bg-blue-500/10 text-blue-700 border-blue-200" },
  labor:     { labelKey: "wd.cat.labor",     icon: Hammer, color: "bg-red-900/10 text-red-900 border-red-300" },
  overhead:  { labelKey: "wd.cat.overhead",  icon: Landmark, color: "bg-purple-500/10 text-purple-700 border-purple-200" },
  profit:    { labelKey: "wd.cat.profit",    icon: TrendingUp, color: "bg-green-500/10 text-green-700 border-green-200" },
  tax:       { labelKey: "wd.cat.tax",       icon: DollarSign, color: "bg-red-500/10 text-red-700 border-red-200" },
};

export default function Bookkeeping() {
  const t = useT();
  const { toast } = useToast();
  const { formatCurrency } = useLocaleFormatters();
  const queryClient = useQueryClient();
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [viewingReceiptId, setViewingReceiptId] = useState<number | null>(null);

  const statementInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  const [generalOpen, setGeneralOpen] = useState(false);
  const [savingGeneral, setSavingGeneral] = useState(false);
  const emptyGeneral = { category: "overhead", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" };
  const [generalForm, setGeneralForm] = useState(emptyGeneral);
  const [generalReceipt, setGeneralReceipt] = useState<File | null>(null);

  const refreshBookkeeping = () => queryClient.invalidateQueries({ queryKey: ["bookkeeping"] });

  // Import a bank-statement PDF: parse it into transactions, then send them to
  // the import endpoint which silently skips already-recorded ones and files
  // the rest as general overhead. We only surface the summary count.
  const handleStatementSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (statementInputRef.current) statementInputRef.current.value = "";
    if (!file) return;
    if (file.type !== "application/pdf") {
      toast({ title: t("book.import.pdfOnly"), variant: "destructive" });
      return;
    }
    setImporting(true);
    try {
      const base64 = await fileToBase64(file);
      const parseRes = await apiFetch("/ai/parse-bank-statement", {
        method: "POST",
        body: JSON.stringify({ file: base64, mimeType: "application/pdf" }),
      }) as { transactions?: ParsedTxn[] };
      const transactions = Array.isArray(parseRes.transactions) ? parseRes.transactions : [];
      if (transactions.length === 0) {
        toast({ title: t("book.import.noneFound"), description: t("book.import.noneFoundDesc") });
        return;
      }
      const importRes = await apiFetch("/expenses/import-bank-statement", {
        method: "POST",
        body: JSON.stringify({ transactions }),
      }) as { addedCount: number; skippedCount: number };
      refreshBookkeeping();
      toast({
        title: t("book.import.done"),
        description: t("book.import.summary", {
          added: String(importRes.addedCount),
          skipped: String(importRes.skippedCount),
        }),
      });
    } catch {
      toast({ title: t("book.import.failed"), variant: "destructive" });
    } finally {
      setImporting(false);
    }
  };

  const submitGeneralExpense = async () => {
    const amountNum = Number(generalForm.amount);
    if (!generalForm.description.trim() || !Number.isFinite(amountNum) || amountNum <= 0 || !generalForm.date) {
      toast({ title: t("book.general.missing"), variant: "destructive" });
      return;
    }
    setSavingGeneral(true);
    try {
      let result: { skipped?: string };
      if (generalReceipt) {
        const fd = new FormData();
        fd.append("category", generalForm.category);
        fd.append("description", generalForm.description);
        fd.append("amount", String(amountNum));
        fd.append("date", generalForm.date);
        if (generalForm.notes) fd.append("notes", generalForm.notes);
        fd.append("file", generalReceipt);
        result = await apiFetch("/expenses/general", { method: "POST", body: fd });
      } else {
        result = await apiFetch("/expenses/general", {
          method: "POST",
          body: JSON.stringify({
            category: generalForm.category,
            description: generalForm.description,
            amount: amountNum,
            date: generalForm.date,
            notes: generalForm.notes || null,
          }),
        });
      }
      refreshBookkeeping();
      setGeneralOpen(false);
      setGeneralForm(emptyGeneral);
      setGeneralReceipt(null);
      toast({
        title: result?.skipped === "duplicate" ? t("book.general.dupSkipped") : t("book.general.added"),
      });
    } catch {
      toast({ title: t("book.general.failed"), variant: "destructive" });
    } finally {
      setSavingGeneral(false);
    }
  };

  // View a receipt (image or PDF) in-context rather than via a raw <a>
  // navigation, which can drop the session in a new tab / installed PWA and
  // log the admin out with a 404. A missing file surfaces as an in-app toast.
  const handleViewReceipt = async (e: Expense) => {
    if (viewingReceiptId === e.id) return;
    const url = e.receiptDriveFileId
      ? `${BASE}/api/drive/files/${e.receiptDriveFileId}`
      : e.receiptObjectPath
        ? `${BASE}/api/storage/objects${e.receiptObjectPath}`
        : null;
    if (!url) return;
    setViewingReceiptId(e.id);
    try {
      const result = await openServerDoc({ url, fetchInit: { credentials: "include" } });
      if (!result.ok) {
        toast({
          title: t("book.receiptViewFailed"),
          description: result.message,
          variant: "destructive",
        });
      }
    } finally {
      setViewingReceiptId(null);
    }
  };

  const { data, isLoading } = useQuery<BookkeepingData>({
    queryKey: ["bookkeeping", categoryFilter],
    queryFn: () => {
      const params = categoryFilter !== "all" ? `?category=${categoryFilter}` : "";
      return apiFetch(`/bookkeeping${params}`);
    },
  });

  const expenses = data?.expenses ?? [];
  const totals = data?.totals ?? {};
  const grandTotal = Object.values(totals).reduce((s, v) => s + v, 0);

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full space-y-6">
      <PageHeader title={t("page.bookkeeping.title")} description={t("page.bookkeeping.desc")}>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={statementInputRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={handleStatementSelect}
          />
          <Button
            variant="outline"
            className="rounded-xl"
            disabled={importing}
            onClick={() => statementInputRef.current?.click()}
          >
            {importing
              ? <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              : <FileUp className="h-4 w-4 mr-2" />}
            {t("book.import.button")}
          </Button>
          <Button className="rounded-xl" onClick={() => setGeneralOpen(true)}>
            <Plus className="h-4 w-4 mr-2" />
            {t("book.general.button")}
          </Button>
          <Select value={categoryFilter} onValueChange={setCategoryFilter}>
            <SelectTrigger className="w-40 rounded-xl bg-background">
              <SelectValue placeholder={t("book.allCategories")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("book.allCategories")}</SelectItem>
              {Object.entries(CATEGORY_CONFIG).map(([k, v]) => (
                <SelectItem key={k} value={k}>{t(v.labelKey)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </PageHeader>

      <Dialog open={generalOpen} onOpenChange={(o) => { if (!savingGeneral) { setGeneralOpen(o); if (!o) { setGeneralForm(emptyGeneral); setGeneralReceipt(null); } } }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("book.general.title")}</DialogTitle>
            <DialogDescription>{t("book.general.desc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>{t("form.category")}</Label>
              <Select value={generalForm.category} onValueChange={(v) => setGeneralForm({ ...generalForm, category: v })}>
                <SelectTrigger className="rounded-xl"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(CATEGORY_CONFIG).map(([k, v]) => (
                    <SelectItem key={k} value={k}>{t(v.labelKey)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("form.description")}</Label>
              <Input
                className="rounded-xl"
                value={generalForm.description}
                onChange={(e) => setGeneralForm({ ...generalForm, description: e.target.value })}
                placeholder={t("book.general.descPlaceholder")}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>{t("book.colAmount")}</Label>
                <Input
                  className="rounded-xl"
                  type="number"
                  min="0"
                  step="0.01"
                  value={generalForm.amount}
                  onChange={(e) => setGeneralForm({ ...generalForm, amount: e.target.value })}
                  placeholder="0.00"
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t("book.colDate")}</Label>
                <Input
                  className="rounded-xl"
                  type="date"
                  value={generalForm.date}
                  onChange={(e) => setGeneralForm({ ...generalForm, date: e.target.value })}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>{t("book.general.notes")}</Label>
              <Textarea
                className="rounded-xl"
                rows={2}
                value={generalForm.notes}
                onChange={(e) => setGeneralForm({ ...generalForm, notes: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label>{t("book.general.receipt")}</Label>
              <Input
                className="rounded-xl"
                type="file"
                accept="image/*,application/pdf"
                onChange={(e) => setGeneralReceipt(e.target.files?.[0] ?? null)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-xl" disabled={savingGeneral} onClick={() => setGeneralOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button className="rounded-xl" disabled={savingGeneral} onClick={submitGeneralExpense}>
              {savingGeneral && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {t("book.general.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
        {Object.entries(CATEGORY_CONFIG).map(([key, cfg]) => {
          const Icon = cfg.icon;
          const amount = totals[key] ?? 0;
          return (
            <div key={key} className="bg-card rounded-2xl border border-border/50 p-4 shadow-sm">
              <div className="flex items-center gap-2 mb-2">
                <div className="h-8 w-8 rounded-lg bg-primary/10 flex items-center justify-center">
                  <Icon className="h-4 w-4 text-primary" />
                </div>
                <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{t(cfg.labelKey)}</span>
              </div>
              <p className="text-xl font-bold text-foreground font-display">{formatCurrency(amount)}</p>
            </div>
          );
        })}
      </div>

      {/* Clocked labor (timesheets) — informational, kept OUT of the totals
          above: the Labor total already reflects actual payroll money, and
          adding estimated time-clock labor on top would double-count. */}
      {data?.timesheetLabor && data.timesheetLabor.totalMinutes > 0 && (
        <div className="bg-card border border-border/50 rounded-2xl p-4 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <Clock className="h-5 w-5 text-primary" />
            <div>
              <span className="font-semibold text-foreground">{t("book.timesheetLabor")}</span>
              <p className="text-xs text-muted-foreground mt-0.5">{t("book.timesheetLaborHint")}</p>
            </div>
          </div>
          <span className="text-lg font-bold text-foreground font-display">
            {t("book.timesheetLaborValue", {
              hours: data.timesheetLabor.totalHours.toFixed(2),
              amount: data.timesheetLabor.totalCost !== null
                ? `${data.timesheetLabor.costIncomplete ? "≥ " : ""}${formatCurrency(data.timesheetLabor.totalCost)}`
                : "—",
            })}
          </span>
        </div>
      )}

      {/* Grand Total */}
      <div className="bg-primary/5 border border-primary/20 rounded-2xl p-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <BookOpen className="h-5 w-5 text-primary" />
          <span className="font-semibold text-foreground">{t("book.total", { label: categoryFilter !== "all" ? (CATEGORY_CONFIG[categoryFilter] ? t(CATEGORY_CONFIG[categoryFilter].labelKey) : categoryFilter) : t("book.allExpenses") })}</span>
        </div>
        <span className="text-2xl font-bold text-primary font-display">{formatCurrency(grandTotal)}</span>
      </div>

      {/* Expense Table */}
      <div className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden">
        <div className="overflow-x-auto">
          <Table className="min-w-[720px]">
            <TableHeader className="bg-muted/30">
              <TableRow className="hover:bg-transparent border-border/50">
                <TableHead className="font-semibold text-foreground py-4">{t("book.colDate")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("book.colJobClient")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("form.category")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("form.description")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("book.colWorker")}</TableHead>
                <TableHead className="font-semibold text-foreground text-right">{t("book.colAmount")}</TableHead>
                <TableHead className="font-semibold text-foreground text-center">{t("book.colReceipt")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                Array(6).fill(0).map((_, i) => (
                  <TableRow key={i}>
                    {Array(7).fill(0).map((_, j) => (
                      <TableCell key={j}><Skeleton className="h-6 w-full max-w-[120px]" /></TableCell>
                    ))}
                  </TableRow>
                ))
              ) : !expenses.length ? (
                <TableRow>
                  <TableCell colSpan={7} className="h-32 text-center text-muted-foreground">
                    {t("book.empty")}
                  </TableCell>
                </TableRow>
              ) : (
                expenses.map(e => {
                  const cfg = CATEGORY_CONFIG[e.category];
                  return (
                    <TableRow key={e.id} className="hover:bg-muted/20 border-border/50 transition-colors">
                      <TableCell className="text-sm text-muted-foreground py-4">{e.date}</TableCell>
                      <TableCell>
                        <div className="font-medium text-foreground text-sm">{e.jobTitle ?? "—"}</div>
                        <div className="text-xs text-muted-foreground">{e.clientName ?? ""}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className={cfg?.color ?? "bg-muted text-muted-foreground"}>
                          {cfg ? t(cfg.labelKey) : e.category}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm text-foreground">
                          {e.source === "payroll"
                            ? t(e.payrollClassification === "1099" ? "book.payroll1099" : "book.payrollW2")
                            : e.description}
                        </div>
                        {e.notes && <div className="text-xs text-muted-foreground mt-0.5">{e.notes}</div>}
                      </TableCell>
                      <TableCell>
                        <span className="text-sm text-muted-foreground">{e.workerName ?? t("book.adminLabel")}</span>
                      </TableCell>
                      <TableCell className="text-right font-semibold text-foreground">
                        {formatCurrency(Number(e.amount))}
                      </TableCell>
                      <TableCell className="text-center">
                        {(e.receiptDriveFileId || e.receiptObjectPath) ? (
                          <button
                            type="button"
                            onClick={() => handleViewReceipt(e)}
                            disabled={viewingReceiptId === e.id}
                            className="inline-flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-60"
                          >
                            {viewingReceiptId === e.id
                              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              : <Receipt className="h-3.5 w-3.5" />}
                            {t("btn.view")}
                          </button>
                        ) : (
                          <span className="text-xs text-muted-foreground/50">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>
    </motion.div>
  );
}
