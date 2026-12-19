import { useEffect, useRef, useState } from "react";
import { Check, CreditCard, Loader2 } from "lucide-react";
import { useLocaleFormatters, useT } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type ChatMessage = { id: number; role: "client" | "assistant" | "contractor"; content: string };
export type ClientProjectData = {
  company: { id: number; name: string; phone: string | null; email: string | null; businessHours: string | null; hasLogo: boolean; brandColor: string; onBrandColor: string };
  project: { title: string; step: string; startDate: string | null; jobId: number | null; deposit: { percent: number; amount: number } | null } | null;
  canPayOnline: boolean;
  pendingPayments: { kind: string; jobId: number | null; invoiceId: number | null }[];
  invoiceOwed: Record<string, number>;
  chat: boolean;
  aiReady: boolean;
  messages: ChatMessage[];
};

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

/** The client's project, plus the result of a payment they just made. */
export function useClientProject(token: string | undefined) {
  const [project, setProject] = useState<ClientProjectData | null>(null);
  const [payment, setPayment] = useState<string | null>(null);
  useEffect(() => {
    if (!token) return;
    let live = true;
    (async () => {
      const sessionId = new URLSearchParams(window.location.search).get("session_id");
      if (sessionId) {
        const result = await call<{ status: string }>(`/portal/${token}/payments/confirm`, { sessionId }).catch(() => null);
        if (live && result) setPayment(result.status);
        // A refresh shouldn't announce the same payment again.
        window.history.replaceState(null, "", window.location.pathname);
      }
      const data = await call<ClientProjectData>(`/portal/${token}/project`).catch(() => null);
      if (live) setProject(data);
    })();
    return () => { live = false; };
  }, [token]);
  return { project, payment };
}

const ORDER = ["quote_needed", "waiting_signature", "deposit", "schedule", "scheduled", "in_progress", "final_invoice", "final_payment", "done"];
// How many of the six labels are finished at each step.
const FINISHED = [0, 1, 2, 3, 4, 4, 5, 5, 6];

export function ProjectProgress({ token, data }: { token: string; data: ClientProjectData }) {
  const t = useT();
  const { formatCurrency, formatDate } = useLocaleFormatters();
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { project, company } = data;
  if (!project) return null;
  const finished = FINISHED[ORDER.indexOf(project.step)] ?? 0;
  const color = { background: company.brandColor, color: company.onBrandColor };
  const pending = project.step === "deposit" && data.pendingPayments.some((p) => p.kind === "deposit" && p.jobId === project.jobId);
  const message = pending
    ? t("cproj.now.depositPending")
    : t(`cproj.now.${project.step}`, {
        date: project.startDate ? formatDate(`${project.startDate.slice(0, 10)}T12:00:00`, { weekday: "long", month: "long", day: "numeric" }) : "",
      });

  async function payDeposit() {
    setPaying(true);
    setError(null);
    try {
      const { url } = await call<{ url: string }>(`/portal/${token}/jobs/${project!.jobId}/pay-deposit`, {});
      window.location.href = url;
    } catch (e) {
      setError((e as Error).message);
      setPaying(false);
    }
  }

  return (
    <section className="space-y-4" data-testid="client-progress">
      <h2 className="text-xl font-display font-semibold">{t("cproj.where")}</h2>
      <ol className="grid grid-cols-6 gap-1">
        {[1, 2, 3, 4, 5, 6].map((n) => {
          const done = n <= finished;
          const current = n === finished + 1;
          return (
            <li key={n} aria-current={current ? "step" : undefined} className="min-w-0 text-center">
              <div className={`mb-2 flex h-7 items-center justify-center rounded-sm ${done ? "" : current ? "border-2 bg-background" : "bg-muted"}`} style={done ? color : current ? { borderColor: company.brandColor } : undefined}>
                {done && <Check className="h-4 w-4" aria-hidden />}
              </div>
              <span className={`block text-[11px] leading-tight sm:text-sm ${done || current ? "font-medium" : "text-muted-foreground"}`}>{t(`cproj.s${n}`)}</span>
            </li>
          );
        })}
      </ol>
      <p className="text-lg">{message}</p>
      {project.deposit && !pending && project.deposit.amount > 0 && (data.canPayOnline ? (
        <button type="button" onClick={() => void payDeposit()} disabled={paying} style={color} className="inline-flex min-h-12 items-center rounded-md px-5 font-semibold disabled:opacity-60" data-testid="pay-deposit">
          {paying ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : <CreditCard className="mr-2 h-5 w-5" />}
          {t("cproj.payDeposit", { amount: formatCurrency(project.deposit.amount) })}
        </button>
      ) : (
        <p className="text-sm text-muted-foreground">{t("cproj.payOther", { amount: formatCurrency(project.deposit.amount) })}</p>
      ))}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}

export function ClientChat({ token, data }: { token: string; data: ClientProjectData }) {
  const t = useT();
  const [messages, setMessages] = useState(data.messages);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [messages, busy]);
  if (!data.chat || !data.project) return null;
  const { company } = data;
  const color = { background: company.brandColor, color: company.onBrandColor };

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setError(null);
    const id = Date.now();
    setMessages((m) => [...m, { id, role: "client", content: message }]);
    setText("");
    try {
      const { reply } = await call<{ reply: string }>(`/portal/${token}/chat`, { message });
      setMessages((m) => [...m, { id: id + 1, role: "assistant", content: reply }]);
    } catch (err) {
      setError((err as Error).message);
      setMessages((m) => m.filter((x) => x.id !== id));
      setText(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" data-testid="client-chat">
      <div>
        <h2 className="text-xl font-display font-semibold">{t("cproj.ask")}</h2>
        <p className="text-sm text-muted-foreground">{t(data.aiReady ? "cproj.askDesc" : "cproj.askDescNoAi", { company: company.name })}</p>
      </div>
      <div className="rounded-lg border bg-card p-4">
        {(messages.length > 0 || busy) && (
          <ul ref={list} aria-live="polite" className="mb-4 max-h-96 space-y-4 overflow-y-auto">
            {messages.map((m) => (
              <li key={m.id} className={m.role === "client" ? "ml-10 text-right" : "mr-10"}>
                <span className="text-xs text-muted-foreground">{m.role === "client" ? t("cproj.you") : m.role === "assistant" ? t(data.aiReady ? "cproj.ai" : "cproj.auto") : company.name}</span>
                <p className={`mt-1 inline-block whitespace-pre-wrap break-words rounded-lg px-3 py-2 text-left ${m.role === "client" ? "" : "bg-muted"}`} style={m.role === "client" ? color : undefined}>{m.content}</p>
              </li>
            ))}
            {busy && <li><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></li>}
          </ul>
        )}
        <form onSubmit={(e) => void send(e)} className="flex gap-2">
          <input value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} placeholder={t("cproj.askPh")} aria-label={t("cproj.askPh")} className="h-12 min-w-0 flex-1 rounded-md border bg-background px-3 text-base" />
          <button type="submit" disabled={busy || !text.trim()} style={color} className="h-12 rounded-md px-4 font-semibold disabled:opacity-60">{t("cproj.send")}</button>
        </form>
        {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      </div>
    </section>
  );
}
