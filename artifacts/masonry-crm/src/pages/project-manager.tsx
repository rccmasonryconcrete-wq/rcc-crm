import { useRef, useState } from "react";
import { Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { PageHeader } from "@/components/layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { PictureGrid } from "@/components/crew-visit";
import { compressImage } from "@/lib/compressImage";
import { apiGet, apiSend } from "@/lib/api";
import { useLocaleFormatters, useT } from "@/lib/i18n";

type Question = { id: number; clientId: number; clientName: string; kind: string; question: string; overdueAt: string | null; createdAt: string };
type Fact = { id: number; topic: string; content: string; approved: boolean };
type ProjectRow = {
  clientId: number; clientName: string; hasEmail: boolean; title: string; step: string;
  waitingOn: "contractor" | "client" | "nobody"; startDate: string | null; since: string; paused: boolean;
};
type Overview = {
  enabled: boolean; aiReady: boolean; canEditSettings: boolean; usualNextSteps: string | null;
  questions: Question[]; knowledge: Fact[]; projects: ProjectRow[];
};
type ChatMessage = { id: number; role: "client" | "assistant" | "contractor"; content: string; createdAt: string };
type Delivery = "emailed" | "page_only" | "not_sent";

const KEY = ["project-manager"];
export const PM_COUNT_KEY = ["project-manager-count"];

function useActions() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: KEY }),
    queryClient.invalidateQueries({ queryKey: PM_COUNT_KEY }),
  ]);
  const run = async <T,>(work: () => Promise<T>, success?: (result: T) => string): Promise<boolean> => {
    try {
      const result = await work();
      await refresh();
      if (success) toast({ title: success(result) });
      return true;
    } catch (e) {
      toast({ title: (e as Error).message, variant: "destructive" });
      return false;
    }
  };
  const delivered = ({ delivery }: { delivery: Delivery }) =>
    t(delivery === "emailed" ? "pmgr.sentEmail" : delivery === "page_only" ? "pmgr.sentPage" : "pmgr.answerSaved");
  return { run, delivered };
}

function QuestionItem({ q, usual }: { q: Question; usual: string | null }) {
  const t = useT();
  const { relativeTime } = useLocaleFormatters();
  const { run, delivered } = useActions();
  const [answer, setAnswer] = useState("");
  const [tell, setTell] = useState(true);
  const [remember, setRemember] = useState(false);
  const [topic, setTopic] = useState("");
  const [fact, setFact] = useState("");
  const [busy, setBusy] = useState(false);
  const isNextSteps = q.kind === "schedule";
  const blocked = !answer.trim() || (remember && (!fact.trim() || (!isNextSteps && !topic.trim())));

  return (
    <li className="space-y-3 p-4" data-testid={`pm-question-${q.id}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{q.clientName}, {relativeTime(q.createdAt)}</span>
        {q.overdueAt && <Badge variant="destructive">{t("pmgr.late")}</Badge>}
      </div>
      <p className="font-medium">{q.question}</p>
      <Textarea value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder={t("pmgr.answerPh")} aria-label={t("pmgr.answerPh")} rows={3} maxLength={2000} />
      {isNextSteps && usual && !answer && (
        <Button size="sm" variant="outline" onClick={() => setAnswer(usual)}>{t("pmgr.useUsual")}</Button>
      )}
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={tell} onCheckedChange={(v) => setTell(v === true)} /> {t("pmgr.tell")}
      </label>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={remember} onCheckedChange={(v) => { setRemember(v === true); if (v === true && !fact) setFact(answer); }} /> {t("pmgr.remember")}
      </label>
      {remember && (
        <div className="space-y-2 border-l-2 pl-4">
          <p className="text-xs text-muted-foreground">{t("pmgr.rememberHint")}</p>
          {!isNextSteps && <Input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t("pmgr.topicPh")} aria-label={t("pmgr.topic")} maxLength={120} />}
          <Textarea value={fact} onChange={(e) => setFact(e.target.value)} aria-label={t("pmgr.fact")} rows={2} maxLength={1000} />
        </div>
      )}
      <div className="flex gap-2">
        <Button
          disabled={busy || blocked}
          onClick={async () => {
            setBusy(true);
            await run(() => apiSend<{ delivery: Delivery }>(`/project-manager/questions/${q.id}/answer`, "POST", {
              answer, tellClient: tell, remember: remember ? { topic: topic.trim() || "-", content: fact } : null,
            }), delivered);
            setBusy(false);
          }}
        >
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {tell ? t("pmgr.send") : t("pmgr.saveAnswer")}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void run(() => apiSend(`/project-manager/questions/${q.id}/dismiss`, "POST"))}>{t("pmgr.skip")}</Button>
      </div>
    </li>
  );
}

function Conversation({ clientId }: { clientId: number }) {
  const t = useT();
  const { relativeTime } = useLocaleFormatters();
  const { run, delivered } = useActions();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const key = ["project-manager-chat", clientId];
  const { data } = useQuery({ queryKey: key, queryFn: () => apiGet<ChatMessage[]>(`/project-manager/clients/${clientId}/messages`) });
  return (
    <div className="space-y-3 border-t pt-4">
      {data?.length === 0 && <p className="text-sm text-muted-foreground">{t("pmgr.chatNone")}</p>}
      {data && data.length > 0 && (
        <ul className="max-h-80 space-y-3 overflow-y-auto">
          {data.map((m) => (
            <li key={m.id} className="text-sm">
              <span className="text-muted-foreground">{t(`pmgr.from.${m.role}`)}, {relativeTime(m.createdAt)}</span>
              <p className="whitespace-pre-wrap break-words">{m.content}</p>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!message.trim()) return;
          if (await run(() => apiSend<{ delivery: Delivery }>(`/project-manager/clients/${clientId}/message`, "POST", { message }), delivered)) {
            setMessage("");
            void queryClient.invalidateQueries({ queryKey: key });
          }
        }}
      >
        <Input value={message} onChange={(e) => setMessage(e.target.value)} placeholder={t("pmgr.message")} aria-label={t("pmgr.message")} maxLength={2000} />
        <Button type="submit">{t("pmgr.messageSend")}</Button>
      </form>
    </div>
  );
}

type Site = {
  visits: { id: number; crew: string; startedAt: string; finishedAt: string | null; outcome: "done" | "return" | null; doneToday: string | null; needed: string | null; pictures: { id: number; phase: "before" | "after"; url: string }[] }[];
  notes: { id: number; crew: string; content: string; createdAt: string }[];
  jobPictures: { id: number; url: string }[];
};

function JobSite({ clientId }: { clientId: number }) {
  const t = useT();
  const { relativeTime } = useLocaleFormatters();
  const { run } = useActions();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const key = ["project-manager-site", clientId];
  const { data } = useQuery({ queryKey: key, queryFn: () => apiGet<Site>(`/project-manager/clients/${clientId}/site`) });
  if (!data) return null;
  async function add(files: File[]) {
    setBusy(true);
    await run(async () => {
      for (let i = 0; i < files.length; i += 3) {
        const form = new FormData();
        for (const f of await Promise.all(files.slice(i, i + 3).map(compressImage))) form.append("pictures", f);
        const res = await fetch(`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/project-manager/clients/${clientId}/pictures`, { method: "POST", credentials: "include", body: form });
        if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Request failed (${res.status})`);
      }
    }, () => t("setup.saved"));
    await queryClient.invalidateQueries({ queryKey: key });
    setBusy(false);
  }
  return (
    <div className="space-y-5 border-t pt-4">
      {data.visits.length === 0 && data.notes.length === 0 && <p className="text-sm text-muted-foreground">{t("pmgr.siteNone")}</p>}
      {data.visits.map((v) => (
        <div key={v.id} className="space-y-2">
          <p className="text-sm">
            <span className="font-medium">{v.crew}</span>{", "}
            {v.outcome === "done" ? t("pmgr.visitDone") : v.outcome === "return" ? t("pmgr.visitReturn") : t("pmgr.visitOpen")}{", "}
            <span className="text-muted-foreground">{relativeTime(v.finishedAt ?? v.startedAt)}</span>
          </p>
          {v.doneToday && <p className="whitespace-pre-wrap text-sm"><span className="font-medium">{t("crew.doneToday")}</span> {v.doneToday}</p>}
          {v.needed && <p className="whitespace-pre-wrap text-sm"><span className="font-medium">{t("crew.needed")}</span> {v.needed}</p>}
          {(["before", "after"] as const).map((phase) => {
            const pictures = v.pictures.filter((p) => p.phase === phase);
            return pictures.length > 0 && (
              <div key={phase} className="space-y-1">
                <p className="text-sm text-muted-foreground">{t(`crew.${phase}`)}</p>
                <PictureGrid pictures={pictures} />
              </div>
            );
          })}
        </div>
      ))}
      {data.notes.map((c) => (
        <div key={c.id} className="text-sm">
          <span className="text-muted-foreground">{c.crew}, {relativeTime(c.createdAt)}</span>
          <p className="whitespace-pre-wrap break-words">{c.content}</p>
        </div>
      ))}
      <div className="space-y-2">
        {data.jobPictures.length > 0 && <p className="text-sm font-medium">{t("pmgr.sitePictures")}</p>}
        <PictureGrid pictures={data.jobPictures} />
        <input ref={input} type="file" accept="image/*" multiple className="hidden" onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) void add(files); }} />
        <Button size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}>{busy ? t("crew.sending") : t("pmgr.siteAdd")}</Button>
      </div>
    </div>
  );
}

const WAIT_STYLE = {
  contractor: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
  client: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  nobody: "bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200",
};

function ProjectItem({ p }: { p: ProjectRow }) {
  const t = useT();
  const { formatDate } = useLocaleFormatters();
  const { run } = useActions();
  const [open, setOpen] = useState<"chat" | "site" | null>(null);
  return (
    <li className="p-4" data-testid={`pm-project-${p.clientId}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{p.clientName}</p>
          <p className="text-sm">{t(`pmgr.step.${p.step}`)}{p.step === "scheduled" && p.startDate ? `, ${formatDate(`${p.startDate.slice(0, 10)}T12:00:00`)}` : ""}</p>
          <p className="text-sm text-muted-foreground">
            {t("pmgr.since", { date: formatDate(p.since) })}
            {!p.hasEmail && `. ${t("pmgr.noEmail")}`}
            {p.paused && `. ${t("pmgr.paused")}`}
          </p>
        </div>
        <span className={`shrink-0 rounded-md px-2 py-1 text-xs font-medium ${WAIT_STYLE[p.waitingOn]}`}>{t(`pmgr.on.${p.waitingOn}`)}</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" aria-expanded={open === "chat"} onClick={() => setOpen(open === "chat" ? null : "chat")}>{t("pmgr.chat")}</Button>
        <Button size="sm" variant="outline" aria-expanded={open === "site"} onClick={() => setOpen(open === "site" ? null : "site")}>{t("pmgr.site")}</Button>
        <Button size="sm" variant="ghost" onClick={() => void run(() => apiSend(`/project-manager/clients/${p.clientId}`, "PATCH", { paused: !p.paused }))}>
          {p.paused ? t("pmgr.resume") : t("pmgr.pause")}
        </Button>
      </div>
      {open && <div className="mt-4">{open === "chat" ? <Conversation clientId={p.clientId} /> : <JobSite clientId={p.clientId} />}</div>}
    </li>
  );
}

function FactItem({ fact }: { fact: Fact }) {
  const t = useT();
  const { run } = useActions();
  const [topic, setTopic] = useState(fact.topic);
  const [content, setContent] = useState(fact.content);
  const changed = !fact.approved || topic !== fact.topic || content !== fact.content;
  return (
    <li className="space-y-2 p-4">
      {!fact.approved && <p className="text-sm font-medium text-amber-800 dark:text-amber-300">{t("pmgr.suggested")}</p>}
      <Input value={topic} onChange={(e) => setTopic(e.target.value)} aria-label={t("pmgr.topic")} maxLength={120} />
      <Textarea value={content} onChange={(e) => setContent(e.target.value)} aria-label={t("pmgr.fact")} rows={2} maxLength={1000} />
      <div className="flex gap-2">
        {changed && (
          <Button size="sm" disabled={!topic.trim() || !content.trim()} onClick={() => void run(() => apiSend(`/project-manager/knowledge/${fact.id}`, "PUT", { topic, content }), () => t("setup.saved"))}>
            {t("pmgr.saveFact")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => void run(() => apiSend(`/project-manager/knowledge/${fact.id}`, "DELETE"))}>{t("pmgr.delete")}</Button>
      </div>
    </li>
  );
}

function Teach() {
  const t = useT();
  const { run } = useActions();
  const [topic, setTopic] = useState("");
  const [content, setContent] = useState("");
  return (
    <form
      className="space-y-2 rounded-lg border bg-card p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => apiSend("/project-manager/knowledge", "POST", { topic, content }), () => t("setup.saved"))) {
          setTopic("");
          setContent("");
        }
      }}
    >
      <h3 className="font-medium">{t("pmgr.teach")}</h3>
      <Input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t("pmgr.topicPh")} aria-label={t("pmgr.topic")} maxLength={120} />
      <Textarea value={content} onChange={(e) => setContent(e.target.value)} placeholder={t("pmgr.factPh")} aria-label={t("pmgr.fact")} rows={2} maxLength={1000} />
      <Button type="submit" variant="outline" disabled={!topic.trim() || !content.trim()}>{t("pmgr.add")}</Button>
    </form>
  );
}

export default function ProjectManager() {
  const t = useT();
  const { run } = useActions();
  const [checking, setChecking] = useState(false);
  const { data, error } = useQuery({ queryKey: KEY, queryFn: () => apiGet<Overview>("/project-manager"), refetchInterval: 60_000 });
  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  const rank = { contractor: 0, client: 1, nobody: 2 };
  const projects = [...data.projects].sort((a, b) => rank[a.waitingOn] - rank[b.waitingOn] || a.since.localeCompare(b.since));
  const facts = [...data.knowledge].sort((a, b) => Number(a.approved) - Number(b.approved));

  return (
    <div className="max-w-3xl space-y-10 pb-10">
      <div>
        <PageHeader title={t("pmgr.title")} description={t("pmgr.desc")}>
          {data.enabled && (
            <Button variant="outline" disabled={checking} onClick={async () => { setChecking(true); await run(() => apiSend("/project-manager/run", "POST")); setChecking(false); }}>
              {checking ? t("pmgr.checking") : t("pmgr.check")}
            </Button>
          )}
        </PageHeader>
        {!data.enabled && (
          <div className="space-y-3 rounded-lg border bg-card p-4">
            <p className="font-medium">{t("pmgr.offTitle")}</p>
            <p className="text-sm text-muted-foreground">{t("pmgr.offDesc")}</p>
            {data.canEditSettings && (
              <Button onClick={() => void run(async () => { await apiSend("/onboarding/profile", "PATCH", { pmEnabled: true }); await apiSend("/project-manager/run", "POST"); }, () => t("setup.pm.on"))}>{t("pmgr.turnOn")}</Button>
            )}
          </div>
        )}
        {data.enabled && !data.aiReady && <p className="rounded-lg border bg-muted p-4 text-sm">{t("pmgr.noAi")}</p>}
      </div>

      {data.enabled && (
        <section className="space-y-3">
          <h2 className="text-xl font-semibold">{t("pmgr.needs")}</h2>
          {data.questions.length === 0
            ? <p className="text-sm text-muted-foreground">{t("pmgr.needsNone")}</p>
            : <ul className="divide-y rounded-lg border bg-card">{data.questions.map((q) => <QuestionItem key={q.id} q={q} usual={data.usualNextSteps} />)}</ul>}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{t("pmgr.clients")}</h2>
        {projects.length === 0
          ? <p className="text-sm text-muted-foreground">{t("pmgr.clientsNone")}</p>
          : <ul className="divide-y rounded-lg border bg-card">{projects.map((p) => <ProjectItem key={p.clientId} p={p} />)}</ul>}
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="text-xl font-semibold">{t("pmgr.learned")}</h2>
          <p className="text-sm text-muted-foreground">{t("pmgr.learnedDesc")}</p>
        </div>
        {facts.length > 0 && <ul className="divide-y rounded-lg border bg-card">{facts.map((f) => <FactItem key={`${f.id}-${f.approved}`} fact={f} />)}</ul>}
        <Teach />
      </section>
      {data.canEditSettings && <Button asChild variant="link" className="px-0"><Link href="/setup">{t("pmgr.settings")}</Link></Button>}
    </div>
  );
}
