import { useState, useRef, useEffect } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Calendar,
  Camera,
  CheckCircle,
  CreditCard,
  FileText,
  PenLine,
  Clock,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  Loader2,
  ExternalLink,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { companyLogoUrl } from "@/lib/brand-logo";
import { ClientChat, ProjectProgress, useClientProject } from "@/components/client-project";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface PaymentMilestone {
  label: string;
  percent: number;
  amount: number | string;
  paid: boolean;
  paidAt?: string;
}

interface InvoiceAttachment {
  name: string;
  url?: string;
  requiresSignature?: boolean;
  signedAt?: string;
  signerName?: string;
  signatureData?: string;
}

interface PortalInvoice {
  id: number;
  invoiceNumber: string;
  title: string;
  status: string;
  total: number | string;
  amountPaid: number | string;
  balance: number | string;
  paymentScheduleType?: string;
  paymentMilestones?: PaymentMilestone[];
  attachments?: InvoiceAttachment[];
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Request failed");
  }
  return res.json();
}

interface JobPhoto {
  id: number;
  jobId: number;
  jobTitle: string;
  objectPath: string;
  caption: string | null;
  createdAt: string;
}

interface PortalQuote {
  id: number;
  estimateNumber: string;
  title: string;
  total: string;
  signed: boolean;
  signedAt: string | null;
  signToken: string | null;
  createdAt: string;
}

interface PortalJob {
  id: number;
  title: string;
  status: string;
  startDate: string | null;
  depositPaid: boolean;
  depositLink: string | null;
}

interface PortalData {
  client: {
    id: number;
    firstName: string;
    lastName: string;
    company?: string;
    email?: string;
    phone?: string;
  };
  invoices: PortalInvoice[];
  quotes?: PortalQuote[];
  jobs?: PortalJob[];
  availableDates: string[];
  jobPhotos: JobPhoto[];
}

const MILESTONE_LABEL_KEYS: Record<number, string> = {
  0: "cportal.milestone0",
  1: "cportal.milestone1",
  2: "cportal.milestone2",
};

export default function Portal() {
  const { token } = useParams();
  const { toast } = useToast();
  const t = useT();
  const { formatCurrency: fmtCurrency, formatDate: fmtDate, formatTime: fmtTime } = useLocaleFormatters();

  const [data, setData] = useState<PortalData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { project: clientProject, payment } = useClientProject(token);

  const [bookingDate, setBookingDate] = useState("");
  const [bookingTime, setBookingTime] = useState("");
  const [bookingNotes, setBookingNotes] = useState("");
  const [bookingSubmitting, setBookingSubmitting] = useState(false);
  const [bookingSuccess, setBookingSuccess] = useState(false);

  const [payingInvoiceId, setPayingInvoiceId] = useState<number | null>(null);

  const [expandedInvoice, setExpandedInvoice] = useState<number | null>(null);

  const [signingState, setSigningState] = useState<{
    invoiceId: number;
    attachmentIndex: number;
    name: string;
    typedSig: string;
    mode: "draw" | "type";
  } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [sigSubmitting, setSigSubmitting] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiFetch(`/portal/${token}`)
      .then(setData)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [token]);

  async function handleBook(e: React.FormEvent) {
    e.preventDefault();
    if (!bookingDate || !token) return;
    setBookingSubmitting(true);
    try {
      await apiFetch(`/portal/${token}/book`, {
        method: "POST",
        body: JSON.stringify({ date: bookingDate, startTime: bookingTime, notes: bookingNotes }),
      });
      setBookingSuccess(true);
    } catch (err: unknown) {
      toast({ title: t("status.error"), description: err instanceof Error ? err.message : t("cportal.bookingFailed"), variant: "destructive" });
    } finally {
      setBookingSubmitting(false);
    }
  }

  async function handlePay(invoiceId: number, milestoneIndex?: number) {
    if (!token) return;
    setPayingInvoiceId(invoiceId);
    try {
      const res = await apiFetch(`/portal/${token}/invoices/${invoiceId}/pay`, {
        method: "POST",
        body: JSON.stringify({ milestoneIndex }),
      });
      if (res.url) window.location.href = res.url;
    } catch (err: unknown) {
      toast({ title: t("cportal.paymentError"), description: err instanceof Error ? err.message : t("cportal.paymentFailed"), variant: "destructive" });
      setPayingInvoiceId(null);
    }
  }

  function startSign(invoiceId: number, attachmentIndex: number) {
    setSigningState({ invoiceId, attachmentIndex, name: data?.client ? `${data.client.firstName} ${data.client.lastName}` : "", typedSig: "", mode: "type" });
  }

  function clearCanvas() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function onCanvasMouseDown(e: React.MouseEvent<HTMLCanvasElement>) {
    setIsDrawing(true);
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    ctx.beginPath();
    ctx.moveTo(e.clientX - rect.left, e.clientY - rect.top);
  }

  function onCanvasMouseMove(e: React.MouseEvent<HTMLCanvasElement>) {
    if (!isDrawing) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    ctx.lineTo(e.clientX - rect.left, e.clientY - rect.top);
    ctx.strokeStyle = "#1a1a2e";
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.stroke();
  }

  async function handleSign() {
    if (!signingState || !token) return;
    setSigSubmitting(true);
    try {
      let signatureData: string;
      if (signingState.mode === "draw") {
        signatureData = canvasRef.current?.toDataURL("image/png") || "";
      } else {
        signatureData = signingState.typedSig;
      }
      if (!signatureData) {
        toast({ title: t("cportal.provideSignature"), variant: "destructive" });
        return;
      }
      await apiFetch(`/portal/${token}/invoices/${signingState.invoiceId}/sign`, {
        method: "POST",
        body: JSON.stringify({
          attachmentIndex: signingState.attachmentIndex,
          signatureData,
          signerName: signingState.name,
        }),
      });
      toast({ title: t("cportal.contractSigned"), description: t("cportal.signatureSavedDesc") });
      setSigningState(null);
      const refreshed = await apiFetch(`/portal/${token}`);
      setData(refreshed);
    } catch (err: unknown) {
      toast({ title: t("status.error"), description: err instanceof Error ? err.message : t("cportal.signatureFailed"), variant: "destructive" });
    } finally {
      setSigSubmitting(false);
    }
  }

  function formatCurrency(val: string | number) {
    return fmtCurrency(Number(val));
  }

  function formatDate(dateStr: string) {
    return fmtDate(new Date(dateStr + "T00:00:00"), { weekday: "short", month: "long", day: "numeric", year: "numeric" });
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center">
          <AlertCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
          <h1 className="text-2xl font-bold mb-2">{t("cportal.notFoundTitle")}</h1>
          <p className="text-muted-foreground">{error || t("cportal.notFoundDesc")}</p>
        </div>
      </div>
    );
  }

  const { client, invoices, quotes = [], jobs = [], availableDates, jobPhotos = [] } = data;
  // Invoices are written for the full price; the server works out what is
  // left once deposits are counted.
  const owedOn = (inv: PortalInvoice) => clientProject?.invoiceOwed[inv.id] ?? Number(inv.balance);
  const isPending = (inv: PortalInvoice) => !!clientProject?.pendingPayments.some((p) => p.invoiceId === inv.id);
  const contractInvoices = invoices.filter((inv) => {
    const attachments = inv.attachments || [];
    return attachments.some((a) => a.requiresSignature === true && !a.signedAt);
  });

  return (
    <div className="min-h-screen bg-background">
      {/* Header */}
      <header className="border-b border-border/40 bg-card/50 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3 shrink-0">
            {clientProject?.company.hasLogo ? (
              <img src={companyLogoUrl(clientProject.company.id)} alt={clientProject.company.name} className="h-10 w-auto max-w-[160px] object-contain" />
            ) : (
              <span className="font-display text-lg font-semibold">{clientProject?.company.name}</span>
            )}
          </div>
          <div className="text-sm text-muted-foreground min-w-0 truncate text-right pl-3">
            {client.firstName} {client.lastName}
            {client.company && <span className="text-foreground font-medium"> · {client.company}</span>}
          </div>
        </div>
      </header>

      {/* Payment success banner */}
      {(payment === "paid" || payment === "processing") && (
        <div className="bg-green-50 border-b border-green-200 dark:bg-green-950/30 dark:border-green-800">
          <div className="max-w-4xl mx-auto px-4 py-3 flex items-center gap-2 text-green-700 dark:text-green-400">
            <CheckCircle className="h-5 w-5 shrink-0" />
            <span className="font-medium">{t(payment === "paid" ? "cproj.paid" : "cproj.processing")}</span>
          </div>
        </div>
      )}

      <main className="max-w-4xl mx-auto px-4 py-8 space-y-10">
        <div>
          <h1 className="text-3xl font-display font-bold">{t("cportal.welcome", { name: client.firstName })}</h1>
          <p className="text-muted-foreground mt-1">{t("cportal.intro")}</p>
        </div>

        {token && clientProject && <ProjectProgress token={token} data={clientProject} />}
        {token && clientProject && <ClientChat token={token} data={clientProject} />}

        {/* ── QUOTES ── */}
        {quotes.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-4">
              <FileText className="h-5 w-5 text-primary" />
              <h2 className="text-xl font-display font-semibold">{t("cportal.yourQuotes")}</h2>
            </div>
            <div className="space-y-3">
              {quotes.map((q) => (
                <Card key={q.id} data-testid={`portal-quote-${q.id}`}>
                  <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{q.title}</p>
                      <p className="text-sm text-muted-foreground">#{q.estimateNumber} · {formatCurrency(q.total)}</p>
                    </div>
                    {q.signed ? (
                      <Badge variant="outline" className="text-green-600 border-green-300 shrink-0">
                        <CheckCircle className="h-3.5 w-3.5 mr-1" /> {t("cportal.quoteApproved")}
                      </Badge>
                    ) : q.signToken ? (
                      <Button asChild size="sm" className="shrink-0" data-testid={`portal-quote-sign-${q.id}`}>
                        <a href={`${BASE}/sign/${q.signToken}`}>
                          <PenLine className="h-4 w-4 mr-1" /> {t("cportal.reviewAndSign")}
                        </a>
                      </Button>
                    ) : (
                      <Badge variant="outline" className="shrink-0">{t("cportal.quoteAwaitingLink")}</Badge>
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>
        )}

        {/* ── JOBS ── */}
        {jobs.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-4">
              <Clock className="h-5 w-5 text-primary" />
              <h2 className="text-xl font-display font-semibold">{t("cportal.yourJobs")}</h2>
            </div>
            <div className="space-y-3">
              {jobs.map((job) => (
                <Card key={job.id} data-testid={`portal-job-${job.id}`}>
                  <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{job.title}</p>
                      <p className="text-sm text-muted-foreground">
                        {job.startDate
                          ? t("cportal.jobStarts", { date: formatDate(job.startDate) })
                          : t("cportal.jobNotScheduled")}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <JobStatusBadge status={job.status} />
                      {!job.depositPaid && job.depositLink && !clientProject?.canPayOnline && (
                        <Button asChild size="sm" data-testid={`portal-job-deposit-${job.id}`}>
                          <a href={job.depositLink} target="_blank" rel="noopener noreferrer">
                            <CreditCard className="h-4 w-4 mr-1" /> {t("cportal.payDeposit")}
                          </a>
                        </Button>
                      )}
                      {job.depositPaid && (
                        <Badge variant="outline" className="text-green-600 border-green-300">
                          {t("cportal.depositPaid")}
                        </Badge>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>
        )}

        {/* ── INVOICES ── */}
        <section>
          <div className="flex items-center gap-2 mb-4">
            <CreditCard className="h-5 w-5 text-primary" />
            <h2 className="text-xl font-display font-semibold">{t("cportal.yourInvoices")}</h2>
          </div>
          {invoices.length === 0 ? (
            <Card>
              <CardContent className="py-8 text-center text-muted-foreground">
                {t("cportal.noInvoices")}
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {invoices.map((inv) => {
                const isExpanded = expandedInvoice === inv.id;
                const milestones: PaymentMilestone[] = inv.paymentMilestones || [];
                const isDepositSchedule = inv.paymentScheduleType === "deposit_schedule" && milestones.length > 0;
                const nextUnpaidMilestone = isDepositSchedule ? milestones.findIndex((m) => !m.paid) : -1;

                return (
                  <Card key={inv.id} className="overflow-hidden">
                    <div
                      className="flex items-center justify-between p-4 cursor-pointer"
                      onClick={() => setExpandedInvoice(isExpanded ? null : inv.id)}
                    >
                      <div>
                        <p className="font-semibold">{inv.title}</p>
                        <p className="text-sm text-muted-foreground">#{inv.invoiceNumber}</p>
                      </div>
                      <div className="flex items-center gap-3">
                        <div className="text-right">
                          <p className="font-bold">{formatCurrency(inv.balance)}</p>
                          <p className="text-xs text-muted-foreground">{t("cportal.balanceDue")}</p>
                        </div>
                        <StatusBadge status={inv.status} />
                        {isExpanded ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
                      </div>
                    </div>

                    {isExpanded && (
                      <CardContent className="border-t border-border/50 pt-4 space-y-4">
                        {isDepositSchedule ? (
                          <div className="space-y-2">
                            <p className="text-sm font-medium text-muted-foreground">{t("cportal.paymentSchedule")}</p>
                            {milestones.map((m, i) => (
                              <div key={i} className={`flex items-center justify-between p-3 rounded-lg border ${m.paid ? "bg-green-50 border-green-200 dark:bg-green-950/20 dark:border-green-800" : i === nextUnpaidMilestone ? "bg-primary/5 border-primary/30" : "bg-muted/30 border-border/50"}`}>
                                <div className="flex items-center gap-2">
                                  {m.paid ? (
                                    <CheckCircle className="h-4 w-4 text-green-600" />
                                  ) : (
                                    <Clock className="h-4 w-4 text-muted-foreground" />
                                  )}
                                  <span className="text-sm font-medium">{m.label || (MILESTONE_LABEL_KEYS[i] ? t(MILESTONE_LABEL_KEYS[i]) : "")}</span>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="font-semibold">{formatCurrency(m.amount)}</span>
                                  {!m.paid && i === nextUnpaidMilestone && clientProject?.canPayOnline && !isPending(inv) && (
                                    <Button
                                      size="sm"
                                      onClick={() => handlePay(inv.id, i)}
                                      disabled={payingInvoiceId === inv.id}
                                    >
                                      {payingInvoiceId === inv.id ? <Loader2 className="h-3 w-3 animate-spin" /> : t("cportal.payNow")}
                                    </Button>
                                  )}
                                  {m.paid && <Badge variant="outline" className="text-green-600 border-green-300">{t("invoices.statusPaid")}</Badge>}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div>
                              <p className="text-sm text-muted-foreground">{t("cportal.totalLabel")}: {formatCurrency(inv.total)}</p>
                              <p className="text-sm text-muted-foreground">{t("cportal.paidLabel")}: {formatCurrency(inv.amountPaid)}</p>
                              <p className="font-semibold">{t("cportal.balanceLabel")}: {formatCurrency(inv.balance)}</p>
                              {owedOn(inv) < Number(inv.balance) && (
                                <p className="text-sm">{t("cproj.depositCounted", { amount: formatCurrency(owedOn(inv)) })}</p>
                              )}
                            </div>
                            {owedOn(inv) > 0 && clientProject?.canPayOnline && (isPending(inv) ? (
                              <Badge variant="outline">{t("cproj.payPending")}</Badge>
                            ) : (
                              <Button
                                onClick={() => handlePay(inv.id)}
                                disabled={payingInvoiceId === inv.id}
                                className="w-full sm:w-auto"
                              >
                                {payingInvoiceId === inv.id ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <CreditCard className="h-4 w-4 mr-2" />}
                                {t("cportal.pay", { amount: formatCurrency(owedOn(inv)) })}
                              </Button>
                            ))}
                          </div>
                        )}

                        {/* Attachments */}
                        {inv.attachments && inv.attachments.length > 0 && (
                          <div>
                            <p className="text-sm font-medium text-muted-foreground mb-2">{t("cportal.attachments")}</p>
                            <div className="space-y-2">
                              {(inv.attachments || []).map((att, i) => (
                                <div key={i} className="flex items-center justify-between p-3 rounded-lg border border-border/50 bg-muted/20">
                                  <div className="flex items-center gap-2">
                                    <FileText className="h-4 w-4 text-muted-foreground" />
                                    <div>
                                      <p className="text-sm font-medium">{att.name}</p>
                                      {att.signedAt && (
                                        <p className="text-xs text-green-600">{t("cportal.signedBy", { name: att.signerName ?? "", date: fmtDate(new Date(att.signedAt)) })}</p>
                                      )}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    {att.url && (
                                      <a href={`${BASE}/api${att.url}?portalToken=${token}`} target="_blank" rel="noopener noreferrer">
                                        <Button variant="outline" size="sm">
                                          <ExternalLink className="h-3.5 w-3.5 mr-1" /> {t("btn.view")}
                                        </Button>
                                      </a>
                                    )}
                                    {!att.signedAt && att.requiresSignature !== false && (
                                      <Button size="sm" onClick={() => startSign(inv.id, i)}>
                                        <PenLine className="h-3.5 w-3.5 mr-1" /> {t("cportal.sign")}
                                      </Button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </CardContent>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </section>

        {/* ── CONTRACTS ── */}
        {contractInvoices.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-4">
              <FileText className="h-5 w-5 text-primary" />
              <h2 className="text-xl font-display font-semibold">{t("cportal.contractsToSign")}</h2>
              <Badge variant="outline" className="ml-auto text-xs bg-red-50 text-red-900 border-red-300">
                {t("cportal.pending", { n: contractInvoices.reduce((n, inv) => n + (inv.attachments || []).filter((a) => a.requiresSignature === true && !a.signedAt).length, 0) })}
              </Badge>
            </div>
            <div className="space-y-3">
              {contractInvoices.map((inv) => {
                const unsigned = (inv.attachments || []).filter((a) => a.requiresSignature === true && !a.signedAt);
                return (
                  <Card key={inv.id}>
                    <CardContent className="pt-4 pb-4">
                      <p className="text-sm font-semibold mb-3">{inv.title} <span className="font-normal text-muted-foreground">#{inv.invoiceNumber}</span></p>
                      <div className="space-y-2">
                        {unsigned.map((att, relIdx) => {
                          const absIdx = (inv.attachments || []).indexOf(att);
                          return (
                            <div key={relIdx} className="flex items-center justify-between p-3 rounded-lg border border-red-300 bg-red-50/50">
                              <div className="flex items-center gap-2">
                                <FileText className="h-4 w-4 text-red-900" />
                                <div>
                                  <p className="text-sm font-medium">{att.name}</p>
                                  <p className="text-xs text-muted-foreground">{t("cportal.awaitingSignature")}</p>
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                {att.url && (
                                  <a href={`${BASE}/api${att.url}?portalToken=${token}`} target="_blank" rel="noopener noreferrer">
                                    <Button variant="outline" size="sm">
                                      <ExternalLink className="h-3.5 w-3.5 mr-1" /> {t("btn.view")}
                                    </Button>
                                  </a>
                                )}
                                <Button size="sm" onClick={() => startSign(inv.id, absIdx)}>
                                  <PenLine className="h-3.5 w-3.5 mr-1" /> {t("cportal.sign")}
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </section>
        )}

        {/* ── PROGRESS PHOTOS ── */}
        {jobPhotos.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-4">
              <Camera className="h-5 w-5 text-primary" />
              <h2 className="text-xl font-display font-semibold">{t("cportal.projectProgress")}</h2>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {jobPhotos.map((photo) => (
                <div key={photo.id} className="group relative rounded-xl overflow-hidden bg-muted border border-border/50 aspect-square">
                  <img
                    src={`${BASE}/api/uploads/${photo.objectPath}`}
                    alt={photo.caption || t("cportal.progressPhotoAlt")}
                    className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-105"
                    onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
                  />
                  {photo.caption && (
                    <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-xs px-2 py-1 truncate">
                      {photo.caption}
                    </div>
                  )}
                  <div className="absolute top-1.5 left-1.5">
                    <span className="text-[10px] bg-black/50 text-white rounded-full px-2 py-0.5 backdrop-blur-sm">
                      {photo.jobTitle}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* ── SCHEDULE ── */}
        <section>
          <div className="flex items-center gap-2 mb-4">
            <Calendar className="h-5 w-5 text-primary" />
            <h2 className="text-xl font-display font-semibold">{t("cportal.scheduleJob")}</h2>
          </div>
          {bookingSuccess ? (
            <Card>
              <CardContent className="py-8 text-center">
                <CheckCircle className="h-12 w-12 text-green-500 mx-auto mb-4" />
                <p className="text-lg font-semibold">{t("cportal.requestReceived")}</p>
                <p className="text-muted-foreground mt-1">{t("cportal.requestReceivedDesc")}</p>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <CardContent className="pt-6">
                <form onSubmit={handleBook} className="space-y-4">
                  <div>
                    <Label>{t("cportal.preferredDate")}</Label>
                    <Select value={bookingDate} onValueChange={setBookingDate}>
                      <SelectTrigger>
                        <SelectValue placeholder={t("cportal.selectDate")} />
                      </SelectTrigger>
                      <SelectContent>
                        {availableDates.length === 0 ? (
                          <SelectItem value="_none" disabled>{t("cportal.noDates")}</SelectItem>
                        ) : (
                          availableDates.map((d) => (
                            <SelectItem key={d} value={d}>{formatDate(d)}</SelectItem>
                          ))
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label>{t("cportal.preferredTime")}</Label>
                    <Select value={bookingTime} onValueChange={setBookingTime}>
                      <SelectTrigger>
                        <SelectValue placeholder={t("cportal.anyTime")} />
                      </SelectTrigger>
                      <SelectContent>
                        {["07:00", "08:00", "09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00"].map((time) => (
                          <SelectItem key={time} value={time}>{fmtTime(new Date(`2000-01-01T${time}`), { hour: "numeric", minute: "2-digit" })}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label>{t("cportal.projectDetails")}</Label>
                    <Textarea
                      value={bookingNotes}
                      onChange={(e) => setBookingNotes(e.target.value)}
                      placeholder={t("cportal.projectDetailsPlaceholder")}
                      rows={3}
                    />
                  </div>
                  <Button type="submit" disabled={!bookingDate || bookingSubmitting} className="w-full">
                    {bookingSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Calendar className="h-4 w-4 mr-2" />}
                    {t("cportal.requestThisDate")}
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}
        </section>

        {/* ── SIGNING MODAL ── */}
        {signingState && (
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
            <Card className="w-full max-w-lg">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <PenLine className="h-5 w-5" /> {t("cportal.signContract")}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label>{t("common.fullName")}</Label>
                  <Input
                    value={signingState.name}
                    onChange={(e) => setSigningState((s) => s ? { ...s, name: e.target.value } : s)}
                    placeholder={t("cportal.fullNamePlaceholder")}
                  />
                </div>

                <div className="flex gap-2">
                  <Button variant={signingState.mode === "type" ? "default" : "outline"} size="sm" onClick={() => setSigningState((s) => s ? { ...s, mode: "type" } : s)}>
                    {t("sign.typeSignature")}
                  </Button>
                  <Button variant={signingState.mode === "draw" ? "default" : "outline"} size="sm" onClick={() => setSigningState((s) => s ? { ...s, mode: "draw" } : s)}>
                    {t("sign.drawSignature")}
                  </Button>
                </div>

                {signingState.mode === "type" ? (
                  <div>
                    <Input
                      className="font-serif text-2xl h-16"
                      placeholder={t("sign.typePlaceholder")}
                      value={signingState.typedSig}
                      onChange={(e) => setSigningState((s) => s ? { ...s, typedSig: e.target.value } : s)}
                    />
                  </div>
                ) : (
                  <div>
                    <canvas
                      ref={canvasRef}
                      width={460}
                      height={120}
                      className="border rounded-md bg-white w-full cursor-crosshair"
                      onMouseDown={onCanvasMouseDown}
                      onMouseMove={onCanvasMouseMove}
                      onMouseUp={() => setIsDrawing(false)}
                      onMouseLeave={() => setIsDrawing(false)}
                    />
                    <Button variant="ghost" size="sm" className="mt-1" onClick={clearCanvas}>{t("sign.clear")}</Button>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">
                  {t("cportal.legalNotice")}
                </p>

                <div className="flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => setSigningState(null)}>{t("common.cancel")}</Button>
                  <Button className="flex-1" onClick={handleSign} disabled={sigSubmitting}>
                    {sigSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                    {t("sign.submit")}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </main>

      <footer className="border-t border-border/40 mt-16">
        <div className="max-w-4xl mx-auto px-4 py-6 text-center text-sm text-muted-foreground">
          {t("sign.poweredBy")} <span className="font-semibold text-foreground">{t("common.logoAlt")}</span>
        </div>
      </footer>
    </div>
  );
}

function JobStatusBadge({ status }: { status: string }) {
  const t = useT();
  const map: Record<string, string> = {
    pending: "bg-slate-100 text-slate-600 border-slate-200",
    scheduled: "bg-blue-100 text-blue-700 border-blue-200",
    in_progress: "bg-amber-100 text-amber-700 border-amber-200",
    completed: "bg-green-100 text-green-700 border-green-200",
    cancelled: "bg-red-100 text-red-700 border-red-200",
  };
  const labelMap: Record<string, string> = {
    pending: "cportal.jobStatusPending",
    scheduled: "cportal.jobStatusScheduled",
    in_progress: "cportal.jobStatusInProgress",
    completed: "cportal.jobStatusCompleted",
    cancelled: "cportal.jobStatusCancelled",
  };
  return (
    <Badge variant="outline" className={`text-xs ${map[status] || ""}`}>
      {labelMap[status] ? t(labelMap[status]) : status}
    </Badge>
  );
}

function StatusBadge({ status }: { status: string }) {
  const t = useT();
  const map: Record<string, string> = {
    sent: "bg-blue-100 text-blue-700 border-blue-200",
    partial: "bg-red-100 text-red-900 border-red-300",
    overdue: "bg-red-100 text-red-700 border-red-200",
    paid: "bg-green-100 text-green-700 border-green-200",
    draft: "bg-slate-100 text-slate-600 border-slate-200",
  };
  const labelMap: Record<string, string> = {
    sent: "invoices.statusSent",
    partial: "invoices.statusPartial",
    overdue: "invoices.statusOverdue",
    paid: "invoices.statusPaid",
    draft: "invoices.statusDraft",
  };
  return (
    <Badge variant="outline" className={`text-xs capitalize ${map[status] || ""}`}>
      {labelMap[status] ? t(labelMap[status]) : status}
    </Badge>
  );
}
