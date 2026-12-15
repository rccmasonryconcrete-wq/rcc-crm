import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { motion, AnimatePresence } from "framer-motion";
import {
  BarChart3,
  Bell,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  DollarSign,
  Landmark,
  Plus,
  RefreshCw,
  Scale,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import PayrollTab from "./payroll-tab";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

interface PlReport {
  id: number;
  period: string;
  revenue: string;
  cogs: string;
  grossProfit: string;
  overhead: string;
  operatingProfit: string;
  tax: string;
  netProfit: string;
  breakdown: {
    revenue: number; materials: number; labor: number; cogs: number;
    grossProfit: number; overhead: number; operatingProfit: number;
    tax: number; profitAlloc: number; netProfit: number;
  };
  notified: boolean;
  createdAt: string;
}

interface BalanceSheet {
  id: number;
  period: string;
  cashAndEquivalents: string;
  accountsReceivable: string;
  materialsInventory: string;
  totalCurrentAssets: string;
  fixedAssets: string;
  totalAssets: string;
  unearnedRevenue: string;
  totalCurrentLiabilities: string;
  totalLiabilities: string;
  retainedEarnings: string;
  ownersEquity: string;
  totalEquity: string;
  breakdown: Record<string, number>;
  notified: boolean;
  createdAt: string;
}

function fmt(val: string | number) {
  const n = Number(val);
  return `$${Math.abs(n).toLocaleString(getCurrentLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatPeriod(period: string) {
  const [y, m] = period.split("-");
  return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString(getCurrentLocale(), { month: "long", year: "numeric" });
}

function monthOptions() {
  const options: { value: string; label: string }[] = [];
  const now = new Date();
  for (let i = 1; i <= 24; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const v = `${y}-${m}`;
    options.push({ value: v, label: formatPeriod(v) });
  }
  return options;
}

// ─── P&L Row component ───────────────────────────────────────────────────────
function PlRow({ label, amount, isDeduction, isTotal, color }: {
  label: string; amount: number; isDeduction?: boolean; isTotal?: boolean;
  color?: "green" | "red" | "auto";
}) {
  const n = Number(amount);
  const c = color === "green" ? "text-green-600 dark:text-green-400"
    : color === "red" ? "text-red-600 dark:text-red-400"
    : n >= 0 ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400";
  return (
    <div className={`flex items-center justify-between py-2.5 ${isTotal ? "border-t-2 border-border mt-1 pt-3" : "border-t border-border/40"}`}>
      <span className={`text-sm ${isTotal ? "font-bold text-base" : "font-medium"} text-foreground`}>{label}</span>
      <span className={`text-sm font-semibold tabular-nums ${isTotal ? "text-base font-bold" : ""} ${c}`}>
        {isDeduction && n > 0 ? `(${fmt(n)})` : fmt(n)}
      </span>
    </div>
  );
}

// ─── Balance Sheet Row ───────────────────────────────────────────────────────
function BsRow({ label, amount, isTotal, indent, color }: {
  label: string; amount: number; isTotal?: boolean; indent?: boolean; color?: string;
}) {
  return (
    <div className={`flex items-center justify-between py-2 ${isTotal ? "border-t-2 border-border mt-1 pt-2.5 font-bold" : "border-t border-border/30"}`}>
      <span className={`text-sm ${isTotal ? "font-bold" : "font-medium"} text-foreground ${indent ? "pl-4 text-muted-foreground font-normal" : ""}`}>{label}</span>
      <span className={`text-sm tabular-nums font-semibold ${isTotal ? "text-base" : ""} ${color ?? "text-foreground"}`}>{fmt(amount)}</span>
    </div>
  );
}

// ─── P&L Report Card ─────────────────────────────────────────────────────────
function PlCard({ report }: { report: PlReport }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const b = report.breakdown;
  const isProfit = Number(report.netProfit) >= 0;

  return (
    <Card className={`overflow-hidden border-border/50 border-l-4 ${isProfit ? "border-l-green-500" : "border-l-red-500"}`}>
      <div className="flex items-center justify-between p-5 cursor-pointer hover:bg-muted/30 transition-colors" onClick={() => setOpen(e => !e)}>
        <div className="flex items-center gap-3">
          <div className={`p-2 rounded-xl ${isProfit ? "bg-green-100 dark:bg-green-950/40" : "bg-red-100 dark:bg-red-950/40"}`}>
            {isProfit ? <TrendingUp className="h-5 w-5 text-green-600" /> : <TrendingDown className="h-5 w-5 text-red-600" />}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-semibold text-foreground">{formatPeriod(report.period)}</h3>
              {report.notified && (
                <Badge variant="outline" className="text-xs bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/30">
                  <CheckCircle2 className="h-2.5 w-2.5 mr-1" /> {t("pl.notified")}
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              {t("pl.revenueColon")} {fmt(report.revenue)} · {t("pl.netColon")} <span className={isProfit ? "text-green-600 font-medium" : "text-red-600 font-medium"}>{isProfit ? "+" : ""}{fmt(report.netProfit)}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground hidden sm:block">{new Date(report.createdAt).toLocaleDateString(getCurrentLocale(), { month: "short", day: "numeric", year: "numeric" })}</span>
          {open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
            <CardContent className="border-t border-border/50 pt-5 pb-5">
              <div className="grid sm:grid-cols-2 gap-6">
                <div>
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">{t("pl.incomeStatement")}</h4>
                  <PlRow label={t("pl.revenue")} amount={b.revenue} color="green" />
                  <PlRow label={t("wd.cat.materials")} amount={b.materials} isDeduction color="red" />
                  <PlRow label={t("wd.cat.labor")} amount={b.labor} isDeduction color="red" />
                  <PlRow label={t("pl.grossProfit")} amount={b.grossProfit} isTotal color="auto" />
                  <PlRow label={t("wd.cat.overhead")} amount={b.overhead} isDeduction color="red" />
                  <PlRow label={t("pl.operatingProfit")} amount={b.operatingProfit} isTotal color="auto" />
                  <PlRow label={t("wd.cat.tax")} amount={b.tax} isDeduction color="red" />
                  <PlRow label={t("pl.netProfit")} amount={b.netProfit} isTotal color="auto" />
                </div>
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">{t("pl.keyMetrics")}</h4>
                  {[
                    { label: t("pl.revenue"), val: b.revenue, color: "bg-green-50 dark:bg-green-950/30 border-green-200" },
                    { label: t("pl.totalCogs"), val: b.cogs, color: "bg-red-50 dark:bg-red-950/30 border-red-300" },
                    { label: t("pl.grossMargin"), val: b.revenue > 0 ? ((b.grossProfit / b.revenue) * 100) : 0, isPct: true, color: "bg-blue-50 dark:bg-blue-950/30 border-blue-200" },
                    { label: t("wd.cat.overhead"), val: b.overhead, color: "bg-purple-50 dark:bg-purple-950/30 border-purple-200" },
                    { label: t("pl.netMargin"), val: b.revenue > 0 ? ((b.netProfit / b.revenue) * 100) : 0, isPct: true, color: isProfit ? "bg-green-50 dark:bg-green-950/30 border-green-200" : "bg-red-50 dark:bg-red-950/30 border-red-200" },
                  ].map(item => (
                    <div key={item.label} className={`flex justify-between items-center px-3 py-2 rounded-lg border text-sm ${item.color}`}>
                      <span className="text-muted-foreground">{item.label}</span>
                      <span className="font-semibold tabular-nums">{item.isPct ? `${Number(item.val).toFixed(1)}%` : fmt(item.val)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </CardContent>
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

// ─── Balance Sheet Card ──────────────────────────────────────────────────────
function BsCard({ sheet }: { sheet: BalanceSheet }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const isPositiveEquity = Number(sheet.ownersEquity) >= 0;

  return (
    <Card className={`overflow-hidden border-border/50 border-l-4 ${isPositiveEquity ? "border-l-blue-500" : "border-l-red-500"}`}>
      <div className="flex items-center justify-between p-5 cursor-pointer hover:bg-muted/30 transition-colors" onClick={() => setOpen(e => !e)}>
        <div className="flex items-center gap-3">
          <div className={`p-2 rounded-xl ${isPositiveEquity ? "bg-blue-100 dark:bg-blue-950/40" : "bg-red-100 dark:bg-red-950/40"}`}>
            <Scale className={`h-5 w-5 ${isPositiveEquity ? "text-blue-600" : "text-red-600"}`} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-semibold text-foreground">{formatPeriod(sheet.period)}</h3>
              {sheet.notified && (
                <Badge variant="outline" className="text-xs bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/30">
                  <CheckCircle2 className="h-2.5 w-2.5 mr-1" /> {t("pl.notified")}
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              {t("pl.assetsColon")} {fmt(sheet.totalAssets)} · {t("pl.equityColon")} <span className={isPositiveEquity ? "text-blue-600 font-medium" : "text-red-600 font-medium"}>{fmt(sheet.ownersEquity)}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground hidden sm:block">{new Date(sheet.createdAt).toLocaleDateString(getCurrentLocale(), { month: "short", day: "numeric", year: "numeric" })}</span>
          {open ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
            <CardContent className="border-t border-border/50 pt-5 pb-5">
              <div className="grid sm:grid-cols-3 gap-6">

                {/* Assets */}
                <div>
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{t("pl.assets")}</h4>
                  <p className="text-xs text-muted-foreground/70 mb-2 font-medium">{t("pl.currentAssets")}</p>
                  <BsRow label={t("pl.cashEquivalents")} amount={Number(sheet.cashAndEquivalents)} indent />
                  <BsRow label={t("pl.accountsReceivable")} amount={Number(sheet.accountsReceivable)} indent />
                  <BsRow label={t("pl.materialsInventory")} amount={Number(sheet.materialsInventory)} indent />
                  <BsRow label={t("pl.totalCurrentAssets")} amount={Number(sheet.totalCurrentAssets)} isTotal />
                  <div className="mt-3">
                    <p className="text-xs text-muted-foreground/70 mb-2 font-medium">{t("pl.fixedAssets")}</p>
                    <BsRow label={t("pl.equipmentTools")} amount={Number(sheet.fixedAssets)} indent />
                    <BsRow label={t("pl.totalAssets")} amount={Number(sheet.totalAssets)} isTotal color="text-blue-600" />
                  </div>
                </div>

                {/* Liabilities */}
                <div>
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{t("pl.liabilities")}</h4>
                  <p className="text-xs text-muted-foreground/70 mb-2 font-medium">{t("pl.currentLiabilities")}</p>
                  <BsRow label={t("pl.unearnedRevenue")} amount={Number(sheet.unearnedRevenue)} indent />
                  {sheet.breakdown.overdraftLiability > 0 && (
                    <BsRow label={t("pl.bankOverdraft")} amount={sheet.breakdown.overdraftLiability} indent color="text-red-600" />
                  )}
                  <BsRow label={t("pl.totalLiabilities")} amount={Number(sheet.totalLiabilities)} isTotal color="text-red-600" />
                </div>

                {/* Equity */}
                <div>
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">{t("pl.ownersEquity")}</h4>
                  <BsRow label={t("pl.retainedEarnings")} amount={Number(sheet.retainedEarnings)} indent />
                  <BsRow label={t("pl.totalEquity")} amount={Number(sheet.totalEquity)} isTotal color={isPositiveEquity ? "text-blue-600" : "text-red-600"} />

                  <div className="mt-4 rounded-xl border-2 border-dashed border-border/50 p-3 text-center">
                    <p className="text-xs text-muted-foreground mb-1">{t("pl.accountingCheck")}</p>
                    <p className={`text-sm font-bold ${Math.abs(Number(sheet.totalAssets) - (Number(sheet.totalLiabilities) + Number(sheet.totalEquity))) < 0.01 ? "text-green-600" : "text-red-600"}`}>
                      {Math.abs(Number(sheet.totalAssets) - (Number(sheet.totalLiabilities) + Number(sheet.totalEquity))) < 0.01 ? t("pl.balanceOk") : t("pl.balanceMismatch")}
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">
                      {fmt(sheet.totalAssets)} = {fmt(sheet.totalLiabilities)} + {fmt(sheet.totalEquity)}
                    </p>
                  </div>
                </div>

              </div>
            </CardContent>
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

// ─── Main Page ───────────────────────────────────────────────────────────────
export default function PlReports() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [generatePeriod, setGeneratePeriod] = useState(() => {
    const now = new Date();
    const y = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const m = now.getMonth() === 0 ? 12 : now.getMonth();
    return `${y}-${String(m).padStart(2, "0")}`;
  });

  const { data: plReports, isLoading: plLoading } = useQuery<PlReport[]>({
    queryKey: ["pl-reports"],
    queryFn: () => apiFetch("/accounting/pl-reports"),
  });

  const { data: balanceSheets, isLoading: bsLoading } = useQuery<BalanceSheet[]>({
    queryKey: ["balance-sheets"],
    queryFn: () => apiFetch("/accounting/balance-sheets"),
  });

  const generateMutation = useMutation({
    mutationFn: ({ period, notify }: { period: string; notify: boolean }) =>
      apiFetch("/accounting/reports/generate", {
        method: "POST",
        body: JSON.stringify({ period, notify }),
      }),
    onSuccess: (data: { pl: PlReport; bs: BalanceSheet }) => {
      queryClient.invalidateQueries({ queryKey: ["pl-reports"] });
      queryClient.invalidateQueries({ queryKey: ["balance-sheets"] });
      toast({
        title: t("pl.toastGenerated", { period: formatPeriod(data.pl.period) }),
        description: `${t("pl.toastGeneratedDesc")}${data.pl.notified ? t("pl.toastEmailSent") : ""}`,
      });
    },
    onError: (err: Error) => {
      toast({ title: t("pl.toastGenerateFailed"), description: err.message, variant: "destructive" });
    },
  });

  const latestPl = plReports?.[0];
  const latestBs = balanceSheets?.[0];

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader
        title={t("page.plReports.title")}
        description={t("page.plReports.desc")}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Select value={generatePeriod} onValueChange={setGeneratePeriod}>
            <SelectTrigger className="w-full sm:w-44 rounded-xl h-9 text-sm bg-background border-border/60">
              <Calendar className="h-3.5 w-3.5 mr-1.5 text-muted-foreground" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {monthOptions().map(opt => (
                <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            onClick={() => generateMutation.mutate({ period: generatePeriod, notify: true })}
            disabled={generateMutation.isPending}
            className="rounded-xl h-9 bg-primary gap-1.5 text-sm w-full sm:w-auto"
          >
            {generateMutation.isPending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            {t("pl.generateReports")}
          </Button>
        </div>
      </PageHeader>

      {/* Auto-schedule notice */}
      <div className="mb-6 flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50 dark:bg-blue-950/30 dark:border-blue-800 px-4 py-3">
        <Bell className="h-4 w-4 text-blue-600 shrink-0" />
        <p className="text-sm text-blue-700 dark:text-blue-300">
          {t("pl.autoNoticeBefore")} <strong>{t("pl.autoNoticeBold")}</strong> {t("pl.autoNoticeAfter")}
        </p>
      </div>

      {/* Summary strip from latest reports */}
      {(latestPl || latestBs) && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
          {latestPl && [
            { label: t("pl.revenue"), val: latestPl.breakdown.revenue, color: "text-green-600" },
            { label: t("pl.netProfit"), val: latestPl.breakdown.netProfit, color: latestPl.breakdown.netProfit >= 0 ? "text-green-600" : "text-red-600" },
          ].map(item => (
            <Card key={item.label} className="border-border/50">
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground mb-1">{item.label} <span className="text-muted-foreground/60">({formatPeriod(latestPl.period)})</span></p>
                <p className={`text-lg font-bold tabular-nums ${item.color}`}>{fmt(item.val)}</p>
              </CardContent>
            </Card>
          ))}
          {latestBs && [
            { label: t("pl.totalAssets"), val: Number(latestBs.totalAssets), color: "text-blue-600" },
            { label: t("pl.ownersEquity"), val: Number(latestBs.ownersEquity), color: Number(latestBs.ownersEquity) >= 0 ? "text-blue-600" : "text-red-600" },
          ].map(item => (
            <Card key={item.label} className="border-border/50">
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground mb-1">{item.label} <span className="text-muted-foreground/60">({formatPeriod(latestBs.period)})</span></p>
                <p className={`text-lg font-bold tabular-nums ${item.color}`}>{fmt(item.val)}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Tabs */}
      <Tabs defaultValue="pl">
        <div className="overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0">
        <TabsList className="mb-4 rounded-xl bg-muted/60 p-1">
          <TabsTrigger value="pl" className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm">
            <BarChart3 className="h-4 w-4" /> {t("pl.plStatements")}
            {plReports && plReports.length > 0 && (
              <Badge variant="secondary" className="ml-1 text-xs rounded-full h-5 min-w-5 px-1.5">{plReports.length}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="bs" className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm">
            <Scale className="h-4 w-4" /> {t("pl.balanceSheets")}
            {balanceSheets && balanceSheets.length > 0 && (
              <Badge variant="secondary" className="ml-1 text-xs rounded-full h-5 min-w-5 px-1.5">{balanceSheets.length}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="payroll" className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm">
            <DollarSign className="h-4 w-4" /> {t("payroll.tab")}
          </TabsTrigger>
        </TabsList>
        </div>

        {/* P&L Tab */}
        <TabsContent value="pl">
          {plLoading ? (
            <div className="space-y-3">{[1,2,3].map(i => <Card key={i}><CardContent className="p-5"><Skeleton className="h-16 w-full" /></CardContent></Card>)}</div>
          ) : plReports?.length === 0 ? (
            <Card><CardContent className="py-14 text-center">
              <BarChart3 className="h-12 w-12 text-muted-foreground/30 mx-auto mb-4" />
              <p className="font-medium text-foreground mb-1">{t("pl.noPlYet")}</p>
              <p className="text-sm text-muted-foreground">{t("pl.noPlHint")}</p>
            </CardContent></Card>
          ) : (
            <div className="space-y-3">{plReports?.map(r => <PlCard key={r.id} report={r} />)}</div>
          )}
        </TabsContent>

        {/* Balance Sheet Tab */}
        <TabsContent value="bs">
          {bsLoading ? (
            <div className="space-y-3">{[1,2,3].map(i => <Card key={i}><CardContent className="p-5"><Skeleton className="h-16 w-full" /></CardContent></Card>)}</div>
          ) : balanceSheets?.length === 0 ? (
            <Card><CardContent className="py-14 text-center">
              <Scale className="h-12 w-12 text-muted-foreground/30 mx-auto mb-4" />
              <p className="font-medium text-foreground mb-1">{t("pl.noBsYet")}</p>
              <p className="text-sm text-muted-foreground">{t("pl.noBsHint")}</p>
            </CardContent></Card>
          ) : (
            <div className="space-y-3">{balanceSheets?.map(s => <BsCard key={s.id} sheet={s} />)}</div>
          )}
        </TabsContent>

        <TabsContent value="payroll">
          <PayrollTab />
        </TabsContent>
      </Tabs>
    </motion.div>
  );
}
