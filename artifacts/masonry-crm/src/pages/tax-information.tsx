import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { motion, AnimatePresence } from "framer-motion";
import {
  AlertTriangle,
  BadgeDollarSign,
  ChevronDown,
  ChevronRight,
  FileText,
  Info,
  Lightbulb,
  PercentCircle,
  Receipt,
  Search,
  ShieldCheck,
  TrendingDown,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function apiFetch(path: string) {
  const res = await fetch(`${BASE}/api${path}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

interface TaxTransaction {
  id: number;
  jobId: number;
  jobTitle: string | null;
  clientName: string | null;
  category: string;
  description: string;
  amount: number;
  date: string;
  notes: string | null;
  receiptObjectPath: string | null;
  deductiblePercent: number;
  deductibleAmount: number;
  nonDeductibleAmount: number;
  irsCode: string;
  deductionLabel: string;
  deductionTip: string;
  deductionNotes: string | null;
}

interface TaxCategory {
  category: string;
  label: string;
  irsCode: string;
  totalAmount: number;
  deductibleAmount: number;
  percent: number;
  tip: string;
  notes: string | null;
  count: number;
}

interface TaxData {
  year: string;
  summary: {
    totalExpenses: number;
    totalDeductible: number;
    totalNonDeductible: number;
    deductiblePercent: number;
    taxSavings: {
      at22pct: number;
      at24pct: number;
      at32pct: number;
      selfEmploymentTax: number;
    };
    transactionCount: number;
  };
  categories: TaxCategory[];
  transactions: TaxTransaction[];
}

function formatCurrency(val: number) {
  return `$${val.toLocaleString(getCurrentLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function DeductBadge({ percent }: { percent: number }) {
  const t = useT();
  const color =
    percent === 100 ? "bg-green-100 text-green-700 border-green-200 dark:bg-green-950/40 dark:text-green-300"
    : percent >= 50 ? "bg-yellow-100 text-yellow-700 border-yellow-200 dark:bg-yellow-950/40 dark:text-yellow-300"
    : "bg-red-100 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300";
  return (
    <Badge variant="outline" className={`text-xs font-semibold px-1.5 py-0.5 border ${color}`}>
      {t("tax.percentDeductible", { percent })}
    </Badge>
  );
}

function CategoryRow({ cat, transactions }: { cat: TaxCategory; transactions: TaxTransaction[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [searchTx, setSearchTx] = useState("");

  const catTx = transactions.filter(t => {
    if (t.category !== cat.category) return false;
    if (searchTx === "") return true;
    const q = searchTx.toLowerCase();
    const qNorm = q.replace(/[^a-z0-9]/g, "");
    const rccNorm = ((t as any).leadRccNumber || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return (
      t.description.toLowerCase().includes(q) ||
      (t.jobTitle ?? "").toLowerCase().includes(q) ||
      ((t as any).clientName ?? "").toLowerCase().includes(q) ||
      (qNorm && rccNorm && rccNorm.includes(qNorm))
    );
  });

  const effPct = cat.totalAmount > 0 ? (cat.deductibleAmount / cat.totalAmount) * 100 : 0;

  return (
    <Card className="overflow-hidden border-border/50">
      <div
        className="flex items-center gap-3 p-4 cursor-pointer hover:bg-muted/30 transition-colors select-none"
        onClick={() => setOpen(o => !o)}
      >
        {/* Left accent bar */}
        <div className={`h-10 w-1 rounded-full shrink-0 ${effPct === 100 ? "bg-green-500" : effPct >= 50 ? "bg-yellow-500" : "bg-red-500"}`} />

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-foreground capitalize">{cat.label}</span>
            <DeductBadge percent={cat.percent} />
            <span className="text-xs text-muted-foreground hidden sm:inline">{cat.irsCode}</span>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            {cat.count === 1 ? t("tax.txCountOne", { n: cat.count }) : t("tax.txCountMany", { n: cat.count })} · {t("form.total")}: {formatCurrency(cat.totalAmount)} · {t("tax.deductible")}: {formatCurrency(cat.deductibleAmount)}
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <div className="text-right hidden sm:block">
            <p className="text-sm font-bold text-green-600">{formatCurrency(cat.deductibleAmount)}</p>
            <p className="text-xs text-muted-foreground">{t("tax.deductibleLower")}</p>
          </div>
          {open ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            <div className="border-t border-border/50 bg-muted/20">
              {/* Category tip */}
              <div className="mx-4 mt-4 flex gap-2.5 rounded-xl border border-blue-200 bg-blue-50 dark:bg-blue-950/30 dark:border-blue-800 p-3">
                <Lightbulb className="h-4 w-4 text-blue-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm text-blue-800 dark:text-blue-200 font-medium">{cat.tip}</p>
                  {cat.notes && (
                    <p className="text-xs text-blue-600 dark:text-blue-400 mt-1.5 flex items-start gap-1">
                      <Info className="h-3 w-3 shrink-0 mt-0.5" />
                      {cat.notes}
                    </p>
                  )}
                </div>
              </div>

              {/* Search within category */}
              {cat.count > 4 && (
                <div className="px-4 mt-3">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      placeholder={t("tax.searchTxPlaceholder")}
                      className="pl-8 h-8 text-sm bg-background"
                      value={searchTx}
                      onChange={e => setSearchTx(e.target.value)}
                    />
                  </div>
                </div>
              )}

              {/* Transactions */}
              <div className="p-4 space-y-2">
                {catTx.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-4">{t("tax.noMatchingTx")}</p>
                ) : (
                  catTx.map(tx => (
                    <TxRow key={tx.id} tx={tx} />
                  ))
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

function TxRow({ tx }: { tx: TaxTransaction }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-border/50 bg-background overflow-hidden">
      <div
        className="flex items-center gap-3 px-3 py-2.5 cursor-pointer hover:bg-muted/30 transition-colors"
        onClick={() => setOpen(o => !o)}
      >
        <div className={`h-2 w-2 rounded-full shrink-0 ${tx.deductiblePercent === 100 ? "bg-green-500" : tx.deductiblePercent >= 50 ? "bg-yellow-500" : "bg-red-500"}`} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-foreground truncate">{tx.description}</span>
            {tx.receiptObjectPath && (
              <Badge variant="outline" className="text-xs border-border/50 text-muted-foreground py-0">
                <Receipt className="h-2.5 w-2.5 mr-1" /> {t("invoices.docCat.receipt")}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2 mt-0.5 flex-wrap">
            <span className="text-xs text-muted-foreground">{tx.date}</span>
            {tx.jobTitle && <span className="text-xs text-muted-foreground">· {tx.jobTitle}</span>}
            {tx.clientName && tx.clientName.trim() !== "" && (
              <span className="text-xs text-muted-foreground">· {tx.clientName}</span>
            )}
          </div>
        </div>
        <div className="text-right shrink-0">
          <p className="text-sm font-semibold tabular-nums text-foreground">{formatCurrency(tx.amount)}</p>
          <p className={`text-xs font-medium tabular-nums ${tx.deductiblePercent > 0 ? "text-green-600" : "text-muted-foreground"}`}>
            {tx.deductiblePercent > 0 ? t("tax.amountOff", { amount: formatCurrency(tx.deductibleAmount) }) : t("tax.nonDeductible")}
          </p>
        </div>
        {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />}
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <div className="border-t border-border/50 px-3 py-3 bg-muted/10 space-y-2.5">
              <div className="flex items-start gap-2 text-sm">
                <Lightbulb className="h-3.5 w-3.5 text-red-700 shrink-0 mt-0.5" />
                <p className="text-muted-foreground text-xs">{tx.deductionTip}</p>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="bg-background rounded-lg border border-border/50 p-2">
                  <p className="text-muted-foreground mb-0.5">{t("form.total")}</p>
                  <p className="font-semibold">{formatCurrency(tx.amount)}</p>
                </div>
                <div className="bg-background rounded-lg border border-border/50 p-2">
                  <p className="text-muted-foreground mb-0.5">{t("tax.deductible")}</p>
                  <p className="font-semibold text-green-600">{formatCurrency(tx.deductibleAmount)}</p>
                </div>
                <div className="bg-background rounded-lg border border-border/50 p-2">
                  <p className="text-muted-foreground mb-0.5">{t("tax.nonDeductibleTitle")}</p>
                  <p className="font-semibold text-muted-foreground">{formatCurrency(tx.nonDeductibleAmount)}</p>
                </div>
                <div className="bg-background rounded-lg border border-border/50 p-2">
                  <p className="text-muted-foreground mb-0.5">{t("tax.irsReference")}</p>
                  <p className="font-semibold text-blue-600">{tx.irsCode}</p>
                </div>
              </div>
              {tx.deductionNotes && (
                <p className="text-xs text-muted-foreground flex items-start gap-1.5">
                  <AlertTriangle className="h-3 w-3 text-red-700 shrink-0 mt-0.5" />
                  {tx.deductionNotes}
                </p>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function yearOptions() {
  const curr = new Date().getFullYear();
  return Array.from({ length: 5 }, (_, i) => String(curr - i));
}

export default function TaxInformation() {
  const t = useT();
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [bracket, setBracket] = useState<"at22pct" | "at24pct" | "at32pct">("at24pct");
  const [search, setSearch] = useState("");

  const { data, isLoading } = useQuery<TaxData>({
    queryKey: ["tax-info", year],
    queryFn: () => apiFetch(`/accounting/tax-info?year=${year}`) as Promise<TaxData>,
  });

  const bracketLabels: Record<string, string> = {
    at22pct: "22%",
    at24pct: "24%",
    at32pct: "32%",
  };

  const filteredCategories = useMemo(() => {
    if (!data) return [];
    if (!search.trim()) return data.categories;
    const q = search.toLowerCase();
    return data.categories.filter(c =>
      c.category.toLowerCase().includes(q) ||
      c.label.toLowerCase().includes(q)
    );
  }, [data, search]);

  const estimatedSavings = data?.summary.taxSavings[bracket] ?? 0;

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader
        title={t("page.taxInfo.title")}
        description={t("page.taxInfo.desc")}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Select value={year} onValueChange={setYear}>
            <SelectTrigger className="w-28 rounded-xl h-9 text-sm bg-background border-border/60">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {yearOptions().map(y => <SelectItem key={y} value={y}>{y}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={bracket} onValueChange={v => setBracket(v as typeof bracket)}>
            <SelectTrigger className="w-36 rounded-xl h-9 text-sm bg-background border-border/60">
              <PercentCircle className="h-3.5 w-3.5 mr-1.5 text-muted-foreground" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="at22pct">{t("tax.bracket22")}</SelectItem>
              <SelectItem value="at24pct">{t("tax.bracket24")}</SelectItem>
              <SelectItem value="at32pct">{t("tax.bracket32")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </PageHeader>

      {/* Disclaimer */}
      <div className="mb-6 flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 dark:bg-red-950/20 dark:border-red-800 px-4 py-3">
        <ShieldCheck className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
        <p className="text-sm text-red-900 dark:text-red-300">
          {t("tax.disclaimerStart")}<strong>{t("tax.disclaimerBold")}</strong>{t("tax.disclaimerEnd")}
        </p>
      </div>

      {isLoading ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[1,2,3,4].map(i => <Card key={i}><CardContent className="p-4"><Skeleton className="h-14 w-full" /></CardContent></Card>)}
          </div>
          <Skeleton className="h-48 w-full rounded-xl" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      ) : !data || data.summary.transactionCount === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <FileText className="h-12 w-12 text-muted-foreground/30 mx-auto mb-4" />
            <p className="font-medium text-foreground mb-1">{t("tax.noExpensesFound", { year })}</p>
            <p className="text-sm text-muted-foreground">{t("tax.noExpensesHint")}</p>
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
            <Card className="border-border/50">
              <CardContent className="p-4">
                <div className="flex items-center gap-2 mb-1">
                  <BadgeDollarSign className="h-4 w-4 text-muted-foreground" />
                  <p className="text-xs text-muted-foreground">{t("tax.totalExpenses")}</p>
                </div>
                <p className="text-xl font-bold tabular-nums text-foreground">{formatCurrency(data.summary.totalExpenses)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{data.summary.transactionCount === 1 ? t("tax.txCountOne", { n: data.summary.transactionCount }) : t("tax.txCountMany", { n: data.summary.transactionCount })}</p>
              </CardContent>
            </Card>

            <Card className="border-border/50 border-l-4 border-l-green-500">
              <CardContent className="p-4">
                <div className="flex items-center gap-2 mb-1">
                  <ShieldCheck className="h-4 w-4 text-green-600" />
                  <p className="text-xs text-muted-foreground">{t("tax.deductible")}</p>
                </div>
                <p className="text-xl font-bold tabular-nums text-green-600">{formatCurrency(data.summary.totalDeductible)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t("tax.percentOfExpenses", { percent: data.summary.deductiblePercent })}</p>
              </CardContent>
            </Card>

            <Card className="border-border/50 border-l-4 border-l-blue-500">
              <CardContent className="p-4">
                <div className="flex items-center gap-2 mb-1">
                  <TrendingDown className="h-4 w-4 text-blue-600" />
                  <p className="text-xs text-muted-foreground">{t("tax.estTaxSavings")}</p>
                </div>
                <p className="text-xl font-bold tabular-nums text-blue-600">{formatCurrency(estimatedSavings)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t("tax.atBracket", { bracket: bracketLabels[bracket] })}</p>
              </CardContent>
            </Card>

            <Card className="border-border/50">
              <CardContent className="p-4">
                <div className="flex items-center gap-2 mb-1">
                  <PercentCircle className="h-4 w-4 text-purple-600" />
                  <p className="text-xs text-muted-foreground">{t("tax.seTaxSavings")}</p>
                </div>
                <p className="text-xl font-bold tabular-nums text-purple-600">{formatCurrency(data.summary.taxSavings.selfEmploymentTax)}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{t("tax.selfEmployment")}</p>
              </CardContent>
            </Card>
          </div>

          {/* Tax Savings Breakdown */}
          <Card className="mb-6 border-border/50">
            <CardHeader className="pb-3 pt-4 px-5">
              <CardTitle className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">{t("tax.savingsByBracket")}</CardTitle>
            </CardHeader>
            <CardContent className="px-5 pb-4">
              <div className="grid sm:grid-cols-4 gap-3">
                {[
                  { label: t("tax.bracket22"), val: data.summary.taxSavings.at22pct, key: "at22pct" },
                  { label: t("tax.bracket24"), val: data.summary.taxSavings.at24pct, key: "at24pct" },
                  { label: t("tax.bracket32"), val: data.summary.taxSavings.at32pct, key: "at32pct" },
                  { label: t("tax.seTaxLabel"), val: data.summary.taxSavings.selfEmploymentTax, key: "se" },
                ].map(item => (
                  <button
                    key={item.key}
                    onClick={() => item.key !== "se" && setBracket(item.key as typeof bracket)}
                    className={`text-left rounded-xl border p-3 transition-all ${bracket === item.key ? "border-blue-400 bg-blue-50 dark:bg-blue-950/30" : "border-border/50 hover:border-border"} ${item.key === "se" ? "cursor-default" : ""}`}
                  >
                    <p className="text-xs text-muted-foreground mb-1">{item.label}</p>
                    <p className={`text-base font-bold tabular-nums ${bracket === item.key ? "text-blue-600" : "text-foreground"}`}>{formatCurrency(item.val)}</p>
                  </button>
                ))}
              </div>
            </CardContent>
          </Card>

          {/* Category Breakdown */}
          <div className="flex items-center justify-between mb-3 gap-3">
            <h2 className="text-base font-semibold text-foreground">{t("tax.expenseCategories")}</h2>
            <div className="relative w-40 sm:w-56 shrink-0">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                placeholder={t("tax.filterCategories")}
                className="pl-8 h-8 text-sm bg-background border-border/60 rounded-xl"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-2.5">
            {filteredCategories.length === 0 ? (
              <Card><CardContent className="py-10 text-center text-muted-foreground text-sm">{t("tax.noCategoriesMatch")}</CardContent></Card>
            ) : (
              filteredCategories.map(cat => (
                <CategoryRow key={cat.category} cat={cat} transactions={data.transactions} />
              ))
            )}
          </div>

          {/* Bottom tip */}
          <div className="mt-6 flex items-start gap-3 rounded-xl border border-border/50 bg-muted/30 px-4 py-3">
            <Lightbulb className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
            <p className="text-sm text-muted-foreground">
              <strong className="text-foreground">{t("tax.proTip")}</strong> {t("tax.proTipBody")}
            </p>
          </div>
        </>
      )}
    </motion.div>
  );
}
