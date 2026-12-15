import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { motion } from "framer-motion";
import {
  Bell,
  CalendarDays,
  DollarSign,
  User,
  Mail,
  Users,
  RefreshCw,
  AlertTriangle,
  Clock,
  Building2,
} from "lucide-react";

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

interface ScheduleEntry {
  id: number;
  title: string;
  date: string;
  startTime: string | null;
  endTime: string | null;
  crew: string | null;
  notes: string | null;
  type: string;
  jobId: number | null;
  job: { id: number; title: string; address: string | null; city: string | null; state: string | null } | null;
  client: { id: number; firstName: string; lastName: string; email: string | null; phone: string | null } | null;
}

interface InvoiceItem {
  id: number;
  invoiceNumber: string;
  title: string;
  balance: string;
  dueDate: string | null;
  status: string;
  isOverdue: boolean;
  isDueSoon: boolean;
  client: { id: number; firstName: string; lastName: string; email: string | null; phone: string | null } | null;
}

type SendTarget = "admin" | "client" | "both";

function daysUntil(dateStr: string, t: (k: string, v?: Record<string, string | number>) => string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(dateStr + "T00:00:00");
  const diff = Math.round((target.getTime() - today.getTime()) / 86400000);
  if (diff === 0) return t("reminders.todayLabel");
  if (diff === 1) return t("reminders.tomorrowLabel");
  if (diff < 0) return t("reminders.daysAgo", { n: Math.abs(diff) });
  return t("reminders.inDays", { n: diff });
}

function formatDateShort(d: string) {
  return new Date(d + "T12:00:00Z").toLocaleDateString(getCurrentLocale(), { weekday: "short", month: "short", day: "numeric" });
}

function formatCurrency(val: string | number) {
  return `$${Number(val).toLocaleString(getCurrentLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function DaysTag({ date, isOverdue }: { date: string; isOverdue?: boolean }) {
  const t = useT();
  const label = daysUntil(date, t);
  const isUrgent = label === t("reminders.todayLabel") || label === t("reminders.tomorrowLabel");
  const color = isOverdue
    ? "bg-red-100 text-red-700 border-red-300"
    : isUrgent
      ? "bg-red-100 text-red-900 border-red-300"
      : "bg-blue-100 text-blue-700 border-blue-200";
  return <Badge variant="outline" className={`text-xs font-medium ${color}`}>{label}</Badge>;
}

function SendButtons({ onSend, loading }: { onSend: (t: SendTarget) => void; loading: boolean }) {
  const t = useT();
  return (
    <div className="flex flex-wrap gap-2 mt-3">
      <Button size="sm" variant="outline" disabled={loading} onClick={() => onSend("admin")}
        className="rounded-lg h-8 text-xs gap-1.5 border-border/60">
        <User className="h-3 w-3" /> {t("status.notifyAdmin")}
      </Button>
      <Button size="sm" variant="outline" disabled={loading} onClick={() => onSend("client")}
        className="rounded-lg h-8 text-xs gap-1.5 border-border/60">
        <Mail className="h-3 w-3" /> {t("reminders.notifyClient")}
      </Button>
      <Button size="sm" disabled={loading} onClick={() => onSend("both")}
        className="rounded-lg h-8 text-xs gap-1.5 bg-primary text-white">
        {loading ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Users className="h-3 w-3" />}
        {t("reminders.notifyBoth")}
      </Button>
    </div>
  );
}

export default function Reminders() {
  const t = useT();
  const { toast } = useToast();
  const [sendingKey, setSendingKey] = useState<string | null>(null);

  const { data, isLoading, error, refetch } = useQuery<{ schedule: ScheduleEntry[]; invoices: InvoiceItem[] }>({
    queryKey: ["reminders"],
    queryFn: () => apiFetch("/reminders") as unknown as Promise<{ schedule: ScheduleEntry[]; invoices: InvoiceItem[] }>,
    refetchInterval: 60000,
  });

  const sendMutation = useMutation({
    mutationFn: (payload: { type: "job" | "invoice"; id: number; target: SendTarget }) =>
      apiFetch("/reminders/send", { method: "POST", body: JSON.stringify(payload) }),
    onSuccess: (result: { sent?: string[] }) => {
      setSendingKey(null);
      toast({
        title: t("reminders.sent"),
        description: result.sent?.length
          ? t("reminders.sentTo", { names: result.sent.join(", ") })
          : t("reminders.deliveredSuccess"),
      });
    },
    onError: (err: Error) => {
      setSendingKey(null);
      toast({ title: t("status.failedToSendReminder"), description: err.message, variant: "destructive" });
    },
  });

  const handleSend = (type: "job" | "invoice", id: number, target: SendTarget) => {
    const key = `${type}-${id}-${target}`;
    setSendingKey(key);
    sendMutation.mutate({ type, id, target });
  };

  const schedule = data?.schedule ?? [];
  const invoices = data?.invoices ?? [];

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader
        title={t("page.reminders.title")}
        description={t("page.reminders.desc")}
      >
        <Button variant="outline" size="sm" onClick={() => refetch()} className="rounded-xl gap-1.5">
          <RefreshCw className="h-4 w-4" /> {t("btn.refresh")}
        </Button>
      </PageHeader>

      {/* Setup notice */}
      <div className="mb-6 rounded-xl border border-red-300 bg-red-50 dark:bg-red-950/30 dark:border-red-800 p-4 flex gap-3 items-start">
        <AlertTriangle className="h-5 w-5 text-red-700 shrink-0 mt-0.5" />
        <div>
          <p className="text-sm font-medium text-red-900 dark:text-red-300">{t("reminders.setupTitle")}</p>
          <p className="text-sm text-red-700 dark:text-red-400 mt-0.5">
            {t("reminders.setupBodyPrefix")} <code className="bg-red-100 dark:bg-red-900 px-1 rounded text-xs font-mono">ADMIN_EMAIL</code> {t("reminders.setupBodySuffix")}
          </p>
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-4">
          {[1, 2, 3].map(i => (
            <Card key={i}><CardContent className="p-5"><Skeleton className="h-20 w-full" /></CardContent></Card>
          ))}
        </div>
      ) : error ? (
        <Card><CardContent className="py-10 text-center text-muted-foreground">{(error as Error).message}</CardContent></Card>
      ) : (
        <div className="space-y-10">

          {/* ── UPCOMING JOBS ── */}
          <section>
            <div className="flex items-center gap-2 mb-4">
              <CalendarDays className="h-5 w-5 text-primary" />
              <h2 className="text-lg font-display font-semibold">{t("reminders.upcomingJobs")}</h2>
              {schedule.length > 0 && (
                <Badge variant="secondary" className="rounded-full text-xs">{schedule.length}</Badge>
              )}
            </div>
            {schedule.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-muted-foreground text-sm">
                  {t("reminders.noJobsScheduled")}
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-3">
                {schedule.map(entry => {
                  const address = entry.job
                    ? [entry.job.address, entry.job.city, entry.job.state].filter(Boolean).join(", ")
                    : null;
                  const clientName = entry.client
                    ? `${entry.client.firstName} ${entry.client.lastName}`
                    : null;
                  const sending = sendingKey?.startsWith(`job-${entry.id}-`);
                  return (
                    <Card key={entry.id} className="overflow-hidden border-border/50">
                      <CardContent className="p-5">
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h3 className="font-semibold text-foreground truncate">{entry.title}</h3>
                              <DaysTag date={entry.date} />
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-sm text-muted-foreground">
                              <span className="flex items-center gap-1">
                                <CalendarDays className="h-3.5 w-3.5" />
                                {formatDateShort(entry.date)}{entry.startTime ? ` · ${entry.startTime}` : ""}
                              </span>
                              {clientName && (
                                <span className="flex items-center gap-1">
                                  <User className="h-3.5 w-3.5" />
                                  {clientName}
                                  {entry.client?.email && (
                                    <span className="text-xs text-muted-foreground/70">({entry.client.email})</span>
                                  )}
                                </span>
                              )}
                              {address && (
                                <span className="flex items-center gap-1">
                                  <Building2 className="h-3.5 w-3.5" />
                                  {address}
                                </span>
                              )}
                              {entry.crew && (
                                <span className="flex items-center gap-1">
                                  <Users className="h-3.5 w-3.5" />
                                  {entry.crew}
                                </span>
                              )}
                            </div>
                            {!entry.client?.email && (
                              <p className="text-xs text-red-700 mt-1.5 flex items-center gap-1">
                                <AlertTriangle className="h-3 w-3" /> {t("reminders.noClientEmail")}
                              </p>
                            )}
                          </div>
                        </div>
                        <SendButtons
                          loading={!!sending}
                          onSend={target => handleSend("job", entry.id, target)}
                        />
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </section>

          {/* ── PAYMENT DUE ── */}
          <section>
            <div className="flex items-center gap-2 mb-4">
              <DollarSign className="h-5 w-5 text-primary" />
              <h2 className="text-lg font-display font-semibold">{t("reminders.paymentDue")}</h2>
              {invoices.length > 0 && (
                <Badge variant="secondary" className="rounded-full text-xs">{invoices.length}</Badge>
              )}
            </div>
            {invoices.length === 0 ? (
              <Card>
                <CardContent className="py-8 text-center text-muted-foreground text-sm">
                  {t("reminders.noInvoices")}
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-3">
                {invoices.map(inv => {
                  const clientName = inv.client
                    ? `${inv.client.firstName} ${inv.client.lastName}`
                    : t("status.unknownClient");
                  const sending = sendingKey?.startsWith(`invoice-${inv.id}-`);
                  return (
                    <Card key={inv.id} className={`overflow-hidden border-border/50 ${inv.isOverdue ? "border-l-4 border-l-red-500" : "border-l-4 border-l-red-400"}`}>
                      <CardContent className="p-5">
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <h3 className="font-semibold text-foreground truncate">{inv.title}</h3>
                              {inv.dueDate && <DaysTag date={inv.dueDate} isOverdue={inv.isOverdue} />}
                              {inv.isOverdue && (
                                <Badge variant="outline" className="text-xs bg-red-50 text-red-700 border-red-300">{t("invoices.statusOverdue")}</Badge>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-sm text-muted-foreground">
                              <span className="flex items-center gap-1 font-medium text-foreground">
                                <DollarSign className="h-3.5 w-3.5 text-primary" />
                                {t("invoices.balanceDue", { amount: formatCurrency(inv.balance) })}
                              </span>
                              <span className="flex items-center gap-1">
                                <User className="h-3.5 w-3.5" />
                                {clientName}
                                {inv.client?.email && (
                                  <span className="text-xs text-muted-foreground/70">({inv.client.email})</span>
                                )}
                              </span>
                              {inv.dueDate && (
                                <span className="flex items-center gap-1">
                                  <Clock className="h-3.5 w-3.5" />
                                  {t("invoices.dueShort", { date: formatDateShort(inv.dueDate) })}
                                </span>
                              )}
                              <span className="text-xs text-muted-foreground">#{inv.invoiceNumber}</span>
                            </div>
                            {!inv.client?.email && (
                              <p className="text-xs text-red-700 mt-1.5 flex items-center gap-1">
                                <AlertTriangle className="h-3 w-3" /> {t("reminders.noClientEmail")}
                              </p>
                            )}
                          </div>
                        </div>
                        <SendButtons
                          loading={!!sending}
                          onSend={target => handleSend("invoice", inv.id, target)}
                        />
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </section>

        </div>
      )}
    </motion.div>
  );
}
