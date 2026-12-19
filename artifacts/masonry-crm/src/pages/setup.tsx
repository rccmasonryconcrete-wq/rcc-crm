import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Circle, Loader2, X } from "lucide-react";
import { PageHeader } from "@/components/layout";
import { useAuthContext } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiGet, apiSend } from "@/lib/api";
import { companyLogoUrl } from "@/lib/brand-logo";
import { SETUP_PROFILE_KEY, SETUP_STATUS_KEY, useSetupProfile, useSetupStatus, type SetupProfile, type SetupStatus, type SetupStepKey } from "@/lib/setup";
import { useLocaleFormatters, useT } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const COLORS = ["#1F3A5F", "#7A1F1F", "#1E5B3A", "#B45309", "#4A3728", "#334155", "#0F6E84", "#111111"];
const COMMON_SERVICES = [
  "Concrete Driveway", "Concrete Patio", "Concrete Sidewalk", "Stamped Concrete", "Foundation Repair", "Retaining Wall",
  "Brick Work", "Tuckpointing", "Chimney Repair", "Stone Veneer", "Roofing", "Siding", "Painting", "Remodeling", "Landscaping", "Other",
];

type Tell = (title: string, isError?: boolean) => void;
type SectionProps = {
  profile: SetupProfile;
  status: SetupStatus;
  save: (values: Partial<SetupProfile>) => Promise<boolean>;
  refresh: () => Promise<void>;
  tell: Tell;
};

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function SaveButton({ onSave, label }: { onSave: () => Promise<unknown>; label?: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try { await onSave(); } finally { setBusy(false); }
      }}
    >
      {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
      {label ?? t("setup.save")}
    </Button>
  );
}

type TextKey = "name" | "phone" | "email" | "website" | "address" | "serviceArea" | "businessHours" | "licenseNumber" | "intakeHeadline" | "thankYouMessage" | "emailSignature";

function useDraft<K extends TextKey>(profile: SetupProfile, keys: readonly K[]) {
  const [draft, setDraft] = useState(() => Object.fromEntries(keys.map((k) => [k, profile[k] ?? ""])) as Record<K, string>);
  const bind = (k: K) => ({
    id: `setup-${k}`,
    value: draft[k],
    onChange: (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value })),
  });
  return { draft, bind };
}

function CompanySection({ profile, save }: SectionProps) {
  const t = useT();
  const { draft, bind } = useDraft(profile, ["name", "phone", "email", "website", "address"] as const);
  return (
    <div className="space-y-4">
      <Field id="setup-name" label={t("setup.f.name")}><Input {...bind("name")} autoComplete="organization" /></Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="setup-phone" label={t("setup.f.phone")}><Input {...bind("phone")} type="tel" autoComplete="tel" /></Field>
        <Field id="setup-email" label={t("setup.f.email")}><Input {...bind("email")} type="email" autoComplete="email" /></Field>
        <Field id="setup-website" label={t("setup.f.website")}><Input {...bind("website")} inputMode="url" /></Field>
        <Field id="setup-address" label={t("setup.f.address")}><Input {...bind("address")} autoComplete="street-address" /></Field>
      </div>
      <SaveButton onSave={() => save(draft)} />
    </div>
  );
}

function BrandSection({ profile, save, refresh, tell }: SectionProps) {
  const t = useT();
  const { companyId } = useAuthContext();
  const [color, setColor] = useState(profile.brandColor ?? COLORS[0]!);
  const [uploading, setUploading] = useState(false);
  const [version, setVersion] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setUploading(true);
    try {
      const form = new FormData();
      form.append("logo", file);
      const res = await fetch(`${BASE}/api/onboarding/logo`, { method: "POST", credentials: "include", body: form });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error);
      setVersion(Date.now());
      await refresh();
      tell(t("setup.saved"));
    } catch (e) {
      tell((e as Error).message, true);
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-4">
        {profile.hasLogo && <img src={companyLogoUrl(companyId, version || undefined)} alt={profile.name} className="h-16 max-w-[180px] object-contain" />}
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
        <Button variant="outline" disabled={uploading} onClick={() => input.current?.click()}>
          {uploading ? t("setup.brand.uploading") : profile.hasLogo ? t("setup.brand.replace") : t("setup.brand.upload")}
        </Button>
      </div>
      <div className="space-y-2">
        <Label htmlFor="setup-color">{t("setup.brand.color")}</Label>
        <div className="flex flex-wrap items-center gap-2">
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={c}
              aria-pressed={color.toLowerCase() === c.toLowerCase()}
              onClick={() => setColor(c)}
              className={`h-10 w-10 rounded-md border-2 ${color.toLowerCase() === c.toLowerCase() ? "border-foreground" : "border-transparent"}`}
              style={{ background: c }}
            />
          ))}
          <input id="setup-color" type="color" value={color} onChange={(e) => setColor(e.target.value)} className="h-10 w-14 cursor-pointer rounded-md border bg-transparent" />
        </div>
      </div>
      <SaveButton onSave={() => save({ brandColor: color })} />
    </div>
  );
}

function ServicesSection({ profile, save }: SectionProps) {
  const t = useT();
  const [services, setServices] = useState(profile.services);
  const [next, setNext] = useState("");
  const { draft, bind } = useDraft(profile, ["serviceArea", "businessHours", "licenseNumber"] as const);
  const add = (name: string) => {
    const value = name.trim();
    if (value && !services.some((s) => s.toLowerCase() === value.toLowerCase())) setServices([...services, value]);
    setNext("");
  };
  const ideas = COMMON_SERVICES.filter((s) => !services.includes(s));
  return (
    <div className="space-y-5">
      {services.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {services.map((s) => (
            <li key={s} className="flex items-center rounded-md bg-primary pl-3 text-sm text-primary-foreground">
              {s}
              <button type="button" className="p-2" aria-label={t("setup.services.remove", { name: s })} onClick={() => setServices(services.filter((x) => x !== s))}>
                <X className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); add(next); }}>
        <Input value={next} onChange={(e) => setNext(e.target.value)} placeholder={t("setup.services.add")} aria-label={t("setup.services.add")} maxLength={60} />
        <Button type="submit" variant="outline">{t("setup.services.addBtn")}</Button>
      </form>
      {ideas.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{t("setup.services.ideas")}</p>
          <div className="flex flex-wrap gap-2">
            {ideas.map((s) => (
              <button key={s} type="button" onClick={() => add(s)} className="rounded-md border px-3 py-2 text-sm hover:bg-muted">{s}</button>
            ))}
          </div>
        </div>
      )}
      <Field id="setup-serviceArea" label={t("setup.f.serviceArea")} hint={t("setup.f.serviceAreaHint")}><Input {...bind("serviceArea")} /></Field>
      <Field id="setup-businessHours" label={t("setup.f.hours")} hint={t("setup.f.hoursHint")}><Input {...bind("businessHours")} /></Field>
      <Field id="setup-licenseNumber" label={`${t("setup.f.license")} ${t("common.optional")}`}><Input {...bind("licenseNumber")} /></Field>
      <SaveButton onSave={() => save({ ...draft, services: next.trim() ? [...services, next.trim()] : services })} />
    </div>
  );
}

function EmailSection({ profile, save, refresh, tell }: SectionProps) {
  const t = useT();
  const { draft, bind } = useDraft(profile, ["intakeHeadline", "thankYouMessage", "emailSignature"] as const);
  async function sendSample() {
    if (!(await save(draft))) return;
    try {
      const { to } = await apiSend<{ to: string }>("/onboarding/test-email", "POST");
      tell(t("setup.email.sent", { email: to }));
      await refresh();
    } catch (e) {
      tell((e as Error).message, true);
    }
  }
  return (
    <div className="space-y-4">
      <Field id="setup-intakeHeadline" label={t("setup.f.headline")} hint={t("setup.f.headlineHint")}><Input {...bind("intakeHeadline")} maxLength={120} /></Field>
      <Field id="setup-thankYouMessage" label={t("setup.f.thanks")} hint={t("setup.f.thanksHint")}>
        <Textarea {...bind("thankYouMessage")} placeholder={profile.thankYouDefault} rows={5} maxLength={800} />
      </Field>
      <Field id="setup-emailSignature" label={t("setup.f.signature")} hint={t("setup.f.signatureHint")}><Textarea {...bind("emailSignature")} rows={3} maxLength={500} /></Field>
      <SaveButton label={t("setup.email.send")} onSave={sendSample} />
    </div>
  );
}

function PaymentsSection({ profile, status, save, refresh, tell }: SectionProps) {
  const t = useT();
  const [percent, setPercent] = useState(String(profile.depositPercent));
  const { stripe } = status;
  if (!status.hasAccess) return <p className="text-sm text-muted-foreground">{t("setup.needTrial")}</p>;
  async function open() {
    try {
      const { url } = await apiSend<{ url: string }>("/connect/start", "POST");
      window.location.href = url;
    } catch (e) {
      tell((e as Error).message, true);
    }
  }
  return (
    <div className="space-y-5">
      {stripe.ready ? (
        <div className="space-y-2">
          <p className="text-sm font-medium">{t("setup.pay.ready")}</p>
          {!stripe.payoutsReady && <p className="text-sm text-amber-800 dark:text-amber-300">{t("setup.pay.noPayout")}</p>}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{stripe.connected ? t("setup.pay.pending") : t("setup.pay.safe")}</p>
      )}
      {(!stripe.ready || !stripe.payoutsReady) && (
        <div className="flex flex-wrap gap-2">
          <SaveButton onSave={open} label={stripe.connected ? t("setup.pay.resume") : t("setup.pay.start")} />
          {stripe.connected && (
            <Button variant="outline" onClick={async () => { await apiGet("/connect/status?refresh=1").catch(() => undefined); await refresh(); }}>
              {t("setup.pay.check")}
            </Button>
          )}
        </div>
      )}
      <Field id="setup-deposit" label={t("setup.f.deposit")} hint={t("setup.f.depositHint")}>
        <div className="flex gap-2">
          <Input id="setup-deposit" type="number" inputMode="numeric" min={0} max={100} value={percent} onChange={(e) => setPercent(e.target.value)} className="w-28" />
          <Button variant="outline" onClick={() => save({ depositPercent: Math.round(Math.min(100, Math.max(0, Number(percent) || 0))) })}>{t("setup.save")}</Button>
        </div>
      </Field>
    </div>
  );
}

function ProjectManagerSection({ profile, save, status }: SectionProps) {
  const t = useT();
  return (
    <div className="space-y-5">
      <label className="flex items-center gap-3">
        <Switch checked={profile.pmEnabled} onCheckedChange={(v) => void save({ pmEnabled: v })} data-testid="switch-pm" />
        <span className="font-medium">{profile.pmEnabled ? t("setup.pm.on") : t("setup.pm.off")}</span>
      </label>
      <p className="text-sm text-muted-foreground">{t("setup.pm.quiet")}</p>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("setup.pm.tone")}</legend>
        <div className="flex flex-wrap gap-2">
          {(["friendly", "professional", "brief"] as const).map((tone) => (
            <Button key={tone} type="button" size="sm" aria-pressed={profile.pmTone === tone} variant={profile.pmTone === tone ? "default" : "outline"} onClick={() => void save({ pmTone: tone })}>
              {t(`setup.pm.tone.${tone}`)}
            </Button>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("setup.pm.days")}</legend>
        <div className="flex flex-wrap gap-2">
          {[2, 3, 5, 7].map((d) => (
            <Button key={d} type="button" size="sm" aria-pressed={profile.pmReminderDays === d} variant={profile.pmReminderDays === d ? "default" : "outline"} onClick={() => void save({ pmReminderDays: d })}>{d}</Button>
          ))}
        </div>
      </fieldset>
      {status.hasAccess && <Button asChild variant="outline"><Link href="/project-manager">{t("setup.pm.open")}</Link></Button>}
    </div>
  );
}

function ShareSection({ status, refresh, tell }: SectionProps) {
  const t = useT();
  const done = !!status.steps.find((s) => s.key === "share_form")?.done;
  return (
    <div className="space-y-4">
      <p className="break-all rounded-md bg-muted p-3 text-sm">{status.intakeUrl}</p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void navigator.clipboard.writeText(status.intakeUrl).then(() => tell(t("setup.form.copied")), (e: Error) => tell(e.message, true))}>{t("setup.form.copy")}</Button>
        <Button asChild variant="outline"><a href={status.intakeUrl} target="_blank" rel="noopener noreferrer">{t("setup.form.view")}</a></Button>
        <Button variant="ghost" onClick={async () => { await apiSend("/onboarding/mark", "POST", { step: "share_form", done: !done }).catch((e: Error) => tell(e.message, true)); await refresh(); }}>
          {done ? t("setup.form.unmark") : t("setup.form.mark")}
        </Button>
      </div>
    </div>
  );
}

function TrialSection() {
  const t = useT();
  return <Button asChild><Link href="/billing">{t("setup.trial.cta")}</Link></Button>;
}

function TeamSection({ status }: SectionProps) {
  const t = useT();
  if (!status.hasAccess) return <p className="text-sm text-muted-foreground">{t("setup.needTrial")}</p>;
  return (
    <div className="flex flex-wrap gap-2">
      <Button asChild><Link href="/workers">{t("setup.team.crew")}</Link></Button>
      <Button asChild variant="outline"><Link href="/settings">{t("setup.team.office")}</Link></Button>
    </div>
  );
}

type QuickBooks = {
  connected: boolean; needsReconnect: boolean; companyName: string | null; lastSyncAt: string | null; invoicesCopied: number;
  problems: { invoiceNumber: string; message: string }[];
};

function QuickBooksSection({ status, refresh, tell }: SectionProps) {
  const t = useT();
  const { relativeTime } = useLocaleFormatters();
  const queryClient = useQueryClient();
  const key = ["quickbooks"];
  const { data } = useQuery({ queryKey: key, queryFn: () => apiGet<QuickBooks>("/quickbooks/status"), enabled: status.hasAccess });
  if (!status.hasAccess) return <p className="text-sm text-muted-foreground">{t("setup.needTrial")}</p>;
  if (!data) return null;
  const connect = async () => {
    try {
      window.location.href = (await apiSend<{ url: string }>("/quickbooks/connect", "POST")).url;
    } catch (e) {
      tell((e as Error).message, true);
    }
  };
  const act = async (path: string) => {
    try {
      queryClient.setQueryData(key, await apiSend<QuickBooks>(path, "POST"));
      await refresh();
    } catch (e) {
      tell((e as Error).message, true);
    }
  };
  if (!data.connected) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{data.needsReconnect ? t("setup.qb.expired") : t("setup.qb.from")}</p>
        <SaveButton onSave={connect} label={t(data.needsReconnect ? "setup.qb.reconnect" : "setup.qb.connect")} />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <p className="font-medium">{data.companyName ? t("setup.qb.on", { name: data.companyName }) : t("setup.qb.onNoName")}</p>
      <p className="text-sm text-muted-foreground">
        {t("setup.qb.count", { n: data.invoicesCopied })}
        {data.lastSyncAt && `. ${t("setup.qb.last", { when: relativeTime(data.lastSyncAt) })}`}
      </p>
      {data.problems.length > 0 && (
        <ul className="space-y-1 text-sm text-destructive">
          {data.problems.map((p) => <li key={p.invoiceNumber}>{t("setup.qb.invoice", { n: p.invoiceNumber, message: p.message })}</li>)}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <SaveButton onSave={() => act("/quickbooks/sync")} label={t("setup.qb.sync")} />
        <Button variant="ghost" onClick={() => void act("/quickbooks/disconnect")}>{t("setup.qb.off")}</Button>
      </div>
    </div>
  );
}

const SECTIONS: Record<SetupStepKey, { text: string; Body: (p: SectionProps) => ReactNode }> = {
  trial: { text: "trial", Body: TrialSection },
  company: { text: "company", Body: CompanySection },
  brand: { text: "brand", Body: BrandSection },
  services: { text: "services", Body: ServicesSection },
  test_email: { text: "email", Body: EmailSection },
  payments: { text: "pay", Body: PaymentsSection },
  project_manager: { text: "pm", Body: ProjectManagerSection },
  share_form: { text: "form", Body: ShareSection },
  quickbooks: { text: "qb", Body: QuickBooksSection },
  team: { text: "team", Body: TeamSection },
};

export default function Setup() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const status = useSetupStatus();
  const profile = useSetupProfile();
  const [open, setOpen] = useState<SetupStepKey | null>(null);
  const picked = useRef(false);

  const tell: Tell = (title, isError) => toast({ title, ...(isError ? { variant: "destructive" as const } : {}) });
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: SETUP_STATUS_KEY }),
      queryClient.invalidateQueries({ queryKey: SETUP_PROFILE_KEY }),
    ]);
  };
  const save = async (values: Partial<SetupProfile>) => {
    try {
      queryClient.setQueryData(SETUP_PROFILE_KEY, await apiSend<SetupProfile>("/onboarding/profile", "PATCH", values));
      await queryClient.invalidateQueries({ queryKey: SETUP_STATUS_KEY });
      tell(t("setup.saved"));
      return true;
    } catch (e) {
      tell((e as Error).message, true);
      return false;
    }
  };

  // Back from Stripe: ask for the latest state and keep that step open. An
  // expired Stripe link comes back as "refresh"; the button makes a new one.
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).get("stripe")) return;
    picked.current = true;
    setOpen("payments");
    window.history.replaceState(null, "", window.location.pathname);
    void apiGet("/connect/status?refresh=1").catch(() => undefined).then(refresh);
  }, []);

  // Back from QuickBooks.
  useEffect(() => {
    const result = new URLSearchParams(window.location.search).get("quickbooks");
    if (!result) return;
    picked.current = true;
    setOpen("quickbooks");
    window.history.replaceState(null, "", window.location.pathname);
    tell(t(result === "connected" ? "setup.qb.connected" : "setup.qb.failed"), result !== "connected");
  }, []);

  // Start on the first thing left to do.
  useEffect(() => {
    if (picked.current || !status.data) return;
    picked.current = true;
    setOpen(status.data.steps.find((s) => s.required && !s.done)?.key ?? null);
  }, [status.data]);

  const error = status.error ?? profile.error;
  if (error) return <p className="text-sm text-destructive">{(error as Error).message}</p>;
  if (!status.data || !profile.data) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  const props: SectionProps = { profile: profile.data, status: status.data, save, refresh, tell };
  const { steps, doneCount, totalCount, complete } = status.data;

  return (
    <div className="max-w-3xl pb-10">
      <PageHeader title={t("setup.title")} description={complete ? t("setup.allDone") : t("setup.desc")} />
      <p className="text-sm font-medium" data-testid="setup-progress">{t("setup.progress", { done: doneCount, total: totalCount })}</p>
      <Progress value={(doneCount / totalCount) * 100} className="mb-6 mt-2 h-2" />
      <ol className="divide-y rounded-lg border bg-card">
        {steps.map((step) => {
          const { text, Body } = SECTIONS[step.key];
          const isOpen = open === step.key;
          return (
            <li key={step.key} data-testid={`setup-step-${step.key}`}>
              <button type="button" aria-expanded={isOpen} onClick={() => { picked.current = true; setOpen(isOpen ? null : step.key); }} className="flex w-full items-center gap-3 p-4 text-left">
                {step.done ? (
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-green-700 text-white"><Check className="h-4 w-4" aria-label={t("setup.doneMark")} /></span>
                ) : (
                  <Circle className="h-6 w-6 shrink-0 text-muted-foreground" aria-label={t("setup.todoMark")} />
                )}
                <span className="flex-1 font-medium">
                  {t(`setup.${text}.title`)}
                  {!step.required && <span className="ml-2 text-sm font-normal text-muted-foreground">{t("setup.optional")}</span>}
                </span>
                <ChevronDown className={`h-5 w-5 shrink-0 text-muted-foreground transition-transform ${isOpen ? "rotate-180" : ""}`} aria-hidden />
              </button>
              {isOpen && (
                <div className="space-y-4 px-4 pb-6 sm:pl-[3.25rem]">
                  <p className="text-sm text-muted-foreground">{t(`setup.${text}.desc`)}</p>
                  <Body {...props} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
