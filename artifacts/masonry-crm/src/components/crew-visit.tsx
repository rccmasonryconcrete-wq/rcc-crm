import { useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { compressImage } from "@/lib/compressImage";
import { useLocaleFormatters } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type Picture = { id: number; url: string };
type VisitData = {
  visit: { id: number; startedAt: string } | null;
  picturesNeeded: number;
  before: Picture[];
  after: Picture[];
  jobPictures: Picture[];
  lastVisit: { finishedAt: string; doneToday: string | null; needed: string | null } | null;
};

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("workerToken") ?? ""}`,
      ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: isForm ? body : JSON.stringify(body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export function PictureGrid({ pictures, onRemove, removeLabel }: { pictures: Picture[]; onRemove?: (id: number) => void; removeLabel?: string }) {
  if (pictures.length === 0) return null;
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-5">
      {pictures.map((p) => (
        <li key={p.id} className="relative aspect-square overflow-hidden rounded-md bg-muted">
          <a href={`${BASE}${p.url}`} target="_blank" rel="noopener noreferrer">
            <img src={`${BASE}${p.url}`} alt="" loading="lazy" className="h-full w-full object-cover" />
          </a>
          {onRemove && (
            <button type="button" aria-label={removeLabel} onClick={() => onRemove(p.id)} className="absolute right-0 top-0 rounded-bl-md bg-black/70 p-2 text-white">
              <X className="h-4 w-4" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function Pictures({ phase, title, ask, pictures, needed: want, busy: working, onAdd, onRemove }: {
  phase: "before" | "after"; title: string; ask: string; pictures: Picture[]; needed: number; busy: string | null;
  onAdd: (phase: "before" | "after", files: File[]) => void; onRemove: (id: number) => void;
}) {
  const { t } = useLocaleFormatters();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        <span className={pictures.length >= want ? "font-medium text-green-700 dark:text-green-400" : "font-medium"} data-testid={`count-${phase}`}>{t("crew.count", { have: pictures.length, n: want })}</span>
      </div>
      {pictures.length < want && <p>{ask}</p>}
      <PictureGrid pictures={pictures} onRemove={onRemove} removeLabel={t("crew.remove")} />
      <input
        ref={input} type="file" accept="image/*" multiple className="hidden" data-testid={`input-${phase}`}
        onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) onAdd(phase, files); }}
      />
      <Button variant="outline" className="h-12 w-full" disabled={working !== null} onClick={() => input.current?.click()}>
        {working === phase ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : <Camera className="mr-2 h-5 w-5" />}
        {working === phase ? t("crew.sending") : t("crew.addPictures")}
      </Button>
    </div>
  );
}

/** The bottom of the crew's job folder: Start, pictures, Finish and comments. */
export function CrewVisit({ leadId }: { leadId: number }) {
  const { t, formatDate, relativeTime } = useLocaleFormatters();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const key = ["crew-visit", leadId];
  const path = `/worker-portal/leads/${leadId}`;
  const { data, error } = useQuery({ queryKey: key, queryFn: () => call<VisitData>(`${path}/visit`) });
  const [busy, setBusy] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [outcome, setOutcome] = useState<"done" | "return" | null>(null);
  const [doneToday, setDoneToday] = useState("");
  const [needed, setNeeded] = useState("");
  const [comment, setComment] = useState("");

  const fail = (e: unknown) => toast({ title: (e as Error).message, variant: "destructive" });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  async function act(name: string, work: () => Promise<void>) {
    setBusy(name);
    try { await work(); } catch (e) { fail(e); } finally { setBusy(null); }
  }

  if (error) return <p role="alert" className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!data) return null;
  const n = data.picturesNeeded;
  const beforeShort = Math.max(0, n - data.before.length);
  const afterReady = data.after.length >= n;

  const addPictures = (phase: "before" | "after", files: File[]) =>
    act(phase, async () => {
      try {
        // A few at a time: a dropped signal loses one batch, not all of them.
        for (let i = 0; i < files.length; i += 3) {
          const form = new FormData();
          form.append("phase", phase);
          for (const f of await Promise.all(files.slice(i, i + 3).map(compressImage))) form.append("pictures", f);
          await call(`${path}/visit/pictures`, "POST", form);
        }
      } finally {
        await refresh();
      }
    });
  const remove = (id: number) => act("remove", async () => { await call(`${path}/visit/pictures/${id}`, "DELETE"); await refresh(); });

  const submit = () =>
    act("finish", async () => {
      await call(`${path}/visit/finish`, "POST", outcome === "done" ? { outcome, doneToday } : { outcome, doneToday, needed });
      toast({ title: t(outcome === "done" ? "crew.sentDone" : "crew.sentReturn") });
      await queryClient.invalidateQueries({ queryKey: ["worker-assigned-leads"] });
      queryClient.removeQueries({ queryKey: key });
      navigate("/worker-portal/jobs");
    });

  return (
    <>
      {data.jobPictures.length > 0 && (
        <section className="space-y-3 rounded-lg border bg-card p-4">
          <h2 className="font-semibold">{t("crew.jobPictures")}</h2>
          <PictureGrid pictures={data.jobPictures} />
        </section>
      )}

      {data.lastVisit && (
        <section className="space-y-2 rounded-lg border bg-card p-4">
          <h2 className="font-semibold">{t("crew.lastTime")}</h2>
          <p className="text-sm text-muted-foreground">{formatDate(data.lastVisit.finishedAt)}</p>
          {data.lastVisit.doneToday && <p className="whitespace-pre-wrap">{data.lastVisit.doneToday}</p>}
          {data.lastVisit.needed && <p className="whitespace-pre-wrap"><span className="font-medium">{t("crew.needed")}</span> {data.lastVisit.needed}</p>}
        </section>
      )}

      <section className="space-y-5 rounded-lg border bg-card p-4" data-testid="crew-visit">
        {!data.visit ? (
          <>
            <p>{t("crew.startHint")}</p>
            <Button className="h-14 w-full text-lg" disabled={busy !== null} onClick={() => act("start", async () => { await call(`${path}/visit/start`, "POST"); await refresh(); })} data-testid="button-start">
              {busy === "start" && <Loader2 className="mr-2 h-5 w-5 animate-spin" />}{t("crew.start")}
            </Button>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">{t("crew.started", { time: relativeTime(data.visit.startedAt) })}</p>
            <Pictures phase="before" title={t("crew.before")} ask={t("crew.beforeAsk", { n })} pictures={data.before} needed={n} busy={busy} onAdd={addPictures} onRemove={remove} />
            {!finishing ? (
              <div className="space-y-2">
                <Button className="h-14 w-full text-lg" disabled={beforeShort > 0 || busy !== null} onClick={() => setFinishing(true)} data-testid="button-finish">{t("crew.finish")}</Button>
                {beforeShort > 0 && <p className="text-sm text-muted-foreground">{t("crew.needBefore", { n: beforeShort })}</p>}
              </div>
            ) : (
              <div className="space-y-5 border-t pt-5">
                <Pictures phase="after" title={t("crew.after")} ask={t("crew.afterAsk", { n })} pictures={data.after} needed={n} busy={busy} onAdd={addPictures} onRemove={remove} />
                {afterReady && (
                  <fieldset className="space-y-3">
                    <legend className="mb-3 text-lg font-semibold">{t("crew.isDone")}</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Button className="h-12" variant={outcome === "done" ? "default" : "outline"} aria-pressed={outcome === "done"} onClick={() => setOutcome("done")}>{t("crew.yesDone")}</Button>
                      <Button className="h-12" variant={outcome === "return" ? "default" : "outline"} aria-pressed={outcome === "return"} onClick={() => setOutcome("return")}>{t("crew.comeBack")}</Button>
                    </div>
                    {outcome && (
                      <>
                        <label className="block space-y-1.5">
                          <span className="text-sm font-medium">{t("crew.doneToday")}{outcome === "done" && ` ${t("common.optional")}`}</span>
                          <Textarea value={doneToday} onChange={(e) => setDoneToday(e.target.value)} rows={3} maxLength={2000} />
                        </label>
                        {outcome === "return" && (
                          <label className="block space-y-1.5">
                            <span className="text-sm font-medium">{t("crew.needed")}</span>
                            <Textarea value={needed} onChange={(e) => setNeeded(e.target.value)} rows={3} maxLength={2000} />
                          </label>
                        )}
                        <Button className="h-14 w-full text-lg" disabled={busy !== null || (outcome === "return" && (!doneToday.trim() || !needed.trim()))} onClick={() => void submit()} data-testid="button-submit-visit">
                          {busy === "finish" && <Loader2 className="mr-2 h-5 w-5 animate-spin" />}{t("crew.submit")}
                        </Button>
                      </>
                    )}
                  </fieldset>
                )}
                <Button variant="ghost" className="w-full" onClick={() => { setFinishing(false); setOutcome(null); }}>{t("crew.notYet")}</Button>
              </div>
            )}
          </>
        )}
      </section>

      <section className="space-y-3 rounded-lg border bg-card p-4">
        <div>
          <h2 className="font-semibold">{t("crew.comment")}</h2>
          <p className="text-sm text-muted-foreground">{t("crew.commentHint")}</p>
        </div>
        <Textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t("crew.commentPh")} aria-label={t("crew.commentPh")} rows={3} maxLength={2000} />
        <Button
          variant="outline"
          disabled={!comment.trim() || busy !== null}
          onClick={() => act("comment", async () => { await call(`${path}/comments`, "POST", { comment }); setComment(""); toast({ title: t("crew.commentSent") }); })}
        >
          {t("crew.commentSend")}
        </Button>
      </section>
    </>
  );
}
