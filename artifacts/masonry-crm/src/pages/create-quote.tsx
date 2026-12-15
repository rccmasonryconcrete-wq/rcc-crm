import { useCreateEstimate, useListClients, getListEstimatesQueryKey } from "@workspace/api-client-react";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { Plus, X, ArrowLeft, FileText, Sparkles, Check, Loader2, Calculator } from "lucide-react";
import { useForm, useFieldArray } from "react-hook-form";
import { motion } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { QuotePhotosSection } from "@/components/quote-photos-section";
import { ConcreteCalculatorDialog } from "@/components/concrete-calculator-dialog";
import { StairCalculatorDialog } from "@/components/stair-calculator-dialog";
import { VeneerCalculatorDialog } from "@/components/veneer-calculator-dialog";
import { TuckPointCalculatorDialog } from "@/components/tuck-point-calculator-dialog";
import { BlockBrickCalculatorDialog } from "@/components/block-brick-calculator-dialog";
import { VENEER_FIXED_PRICE_NOTE } from "@/lib/veneerCalc";
import { trackEvent } from "@/lib/analytics";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function formatPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  const d = digits.startsWith("1") ? digits.slice(1) : digits;
  if (d.length === 0) return "";
  if (d.length <= 3) return `+1 (${d}`;
  if (d.length <= 6) return `+1 (${d.slice(0, 3)}) ${d.slice(3)}`;
  return `+1 (${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6, 10)}`;
}

interface ProjectManagerOption {
  id: number;
  name: string;
  phone: string | null;
  role: string;
}

interface QuoteFormValues {
  date: string;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  clientAddress: string;
  projectManagerName: string;
  projectManagerPhone: string;
  permitNeeded: boolean;
  governmentContract: boolean;
  solicitationNumber: string;
  commercial: boolean;
  scopeOfWork: string;
  lineItems: {
    description: string;
    price: number;
  }[];
  taxRate: number;
  additionalNotes: string;
  depositScheduling: number;
  depositCommencement: number;
  depositCompletion: number;
}

export default function CreateQuote() {
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useT();
  const { formatCurrency } = useLocaleFormatters();
  const { data: existingClients } = useListClients();

  // Saved project managers (workers with the project_manager role) used to
  // populate the PM dropdown. Selecting one auto-fills the name + phone
  // fields; manual free-text entry on those fields remains available.
  const { data: projectManagers } = useQuery<ProjectManagerOption[]>({
    queryKey: ["workers", "project-managers"],
    queryFn: async () => {
      const res = await fetch(`${BASE}/api/workers`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load workers");
      const all = await res.json();
      return Array.isArray(all)
        ? all.filter((w: { role?: string }) => w.role === "project_manager")
        : [];
    },
  });

  // Stable per-form-session idempotency key. The whole create-quote
  // chain (POST /clients → POST /estimates → POST /leads/from-quote) is
  // sent with this same UUID in the `Idempotency-Key` header. The
  // backend stores it on the inserted row (partial unique index per
  // company), so a double-click / network retry returns the existing
  // row instead of inserting a second copy. See task #268.
  const idempotencyKey = useMemo(() => {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    // Fallback for environments without crypto.randomUUID (older Safari).
    return `quote-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }, []);

  const createMutation = useCreateEstimate({
    request: { headers: { "Idempotency-Key": idempotencyKey } },
  });

  // Guards the submit handler against re-entry: if the user clicks
  // before the in-flight chain finishes, the second invocation no-ops
  // instead of firing the whole client/estimate/lead create sequence
  // again. The ref is the source of truth; `isSubmitting` mirrors it
  // for the button-disabled state.
  const submittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // When this page is opened from the Clients page "Add Lead" action for
  // a client who already has at least one job (i.e. it's their 2nd+
  // engagement), we receive ?clientId=N and prefill the contact section
  // from that client. The fields stay editable in case the user wants
  // to tweak anything (e.g. updated phone).
  const prefillClientId = (() => {
    const p = new URLSearchParams(searchString);
    const raw = p.get("clientId");
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : null;
  })();
  const prefilledRef = useRef(false);

  const today = new Date().toISOString().split("T")[0];

  const form = useForm<QuoteFormValues>({
    defaultValues: {
      date: today,
      clientName: "",
      clientEmail: "",
      clientPhone: "",
      clientAddress: "",
      projectManagerName: "",
      projectManagerPhone: "",
      permitNeeded: false,
      governmentContract: false,
      solicitationNumber: "",
      commercial: false,
      scopeOfWork: "",
      lineItems: [{ description: "", price: 0 }],
      taxRate: 0,
      additionalNotes: "",
      depositScheduling: 25,
      depositCommencement: 50,
      depositCompletion: 25,
    },
  });

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "lineItems",
  });

  useEffect(() => {
    if (prefilledRef.current || prefillClientId == null || !existingClients) return;
    const c = existingClients.find((x) => x.id === prefillClientId);
    if (!c) return;
    const fullName = [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
    form.setValue("clientName", fullName, { shouldDirty: false });
    if (c.email) form.setValue("clientEmail", c.email, { shouldDirty: false });
    if (c.phone) form.setValue("clientPhone", formatPhone(c.phone), { shouldDirty: false });
    if (c.address) form.setValue("clientAddress", c.address, { shouldDirty: false });
    prefilledRef.current = true;
  }, [prefillClientId, existingClients, form]);

  const watchLineItems = form.watch("lineItems");
  const watchTaxRate = form.watch("taxRate") || 0;

  const subtotal = watchLineItems.reduce((acc, item) => {
    return acc + (item.price || 0);
  }, 0);

  const taxAmount = subtotal * (watchTaxRate / 100);
  const total = subtotal + taxAmount;

  const [aiSuggestion, setAiSuggestion] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [pendingPhotos, setPendingPhotos] = useState<File[]>([]);
  const [pendingPhotoCaptions, setPendingPhotoCaptions] = useState<string[]>([]);
  const [calcOpen, setCalcOpen] = useState(false);
  const [stairCalcOpen, setStairCalcOpen] = useState(false);
  const [veneerCalcOpen, setVeneerCalcOpen] = useState(false);
  const [tuckCalcOpen, setTuckCalcOpen] = useState(false);
  const [blockBrickCalcOpen, setBlockBrickCalcOpen] = useState(false);

  const handleAiSuggest = async () => {
    const currentScope = form.getValues("scopeOfWork");
    if (!currentScope.trim()) {
      toast({ title: t("quote.aiNeedDescTitle"), description: t("quote.aiNeedDescBody"), variant: "destructive" });
      return;
    }
    setAiLoading(true);
    try {
      const res = await fetch(`${BASE}/api/ai/suggest-scope`, {
        method: "POST",
        // The /api/ai/* endpoints sit behind requireAuth in
        // routes/index.ts. Without credentials the browser never sends
        // the session cookie, so every request comes back as a 401 and
        // the user just sees the "Couldn't generate suggestion" toast.
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          description: currentScope,
          projectType: form.getValues("lineItems")?.[0]?.description || "",
          clientName: form.getValues("clientName") || "",
        }),
      });
      const data = await res.json().catch(() => ({} as { suggestion?: string; error?: string }));
      if (res.ok && data.suggestion) {
        setAiSuggestion(data.suggestion);
      } else {
        toast({
          title: t("quote.aiFailTitle"),
          description: data?.error || (res.status === 401 ? t("quote.aiSignInAgain") : `HTTP ${res.status}`),
          variant: "destructive",
        });
      }
    } catch {
      toast({ title: t("quote.aiServiceFailed"), variant: "destructive" });
    } finally {
      setAiLoading(false);
    }
  };

  // Read the clicked submit button via the native SubmitEvent.submitter
  // — using a useState toggle in onClick is racy because React batches
  // state updates and onSubmit runs before the toggle takes effect, so
  // first-click could send the previous mode. The Save/Publish buttons
  // share the same form and distinguish themselves with `value`.
  // Tracked separately for the in-flight button label.
  const [submitMode, setSubmitMode] = useState<"draft" | "publish">("publish");

  const onSubmit = async (data: QuoteFormValues, event?: React.BaseSyntheticEvent) => {
    // Re-entry guard. The submit button is also disabled in the UI, but
    // browsers can fire `submit` once for the click and once for a
    // pressed Enter before React rerenders the disabled state, and the
    // backend create chain spans three sequential requests (client →
    // estimate → lead) — a second invocation here would race them and
    // produce duplicates. The ref is the source of truth; clear it in
    // both the success and error paths so retries after a failure work.
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    const finishSubmission = () => {
      submittingRef.current = false;
      setIsSubmitting(false);
    };

    const submitter = (event?.nativeEvent as SubmitEvent | undefined)?.submitter as HTMLButtonElement | null;
    const mode: "draft" | "publish" = submitter?.value === "draft" ? "draft" : "publish";
    setSubmitMode(mode);
    try {
      const nameParts = data.clientName.trim().split(/\s+/);
      const firstName = nameParts[0] || "Client";
      const lastName = nameParts.slice(1).join(" ") || ".";

      // When we arrived here via "Add separate lead" (?clientId=N), attach
      // the new estimate to that exact customer by identity so a second RCC
      // quote links to the same record rather than spawning a duplicate. The
      // id from the URL is authoritative — we use it directly and never fall
      // into the new-client branch, even if the clients list hasn't loaded.
      // Otherwise fall back to matching on the typed name.
      const matchedClient = existingClients?.find(
        (c) =>
          c.firstName.toLowerCase() === firstName.toLowerCase() &&
          c.lastName.toLowerCase() === lastName.toLowerCase()
      );

      let clientId = prefillClientId ?? matchedClient?.id;

      if (!clientId) {
        const res = await fetch(`${BASE}/api/clients`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // Replay-safe: the backend returns the existing row for
            // the same key instead of inserting a duplicate.
            "Idempotency-Key": idempotencyKey,
          },
          credentials: "include",
          body: JSON.stringify({
            firstName,
            lastName,
            email: data.clientEmail,
            phone: data.clientPhone,
            address: data.clientAddress,
            status: "active",
          }),
        });
        const newClient = await res.json();
        clientId = newClient.id;
      }

      const lineItemsWithTotals = data.lineItems.map((item) => ({
        description: item.description,
        quantity: 1,
        unit: "ea",
        unitPrice: item.price,
        total: item.price,
      }));

      const quoteMetadata = JSON.stringify({
        _quoteData: true,
        date: data.date,
        clientName: data.clientName,
        clientEmail: data.clientEmail,
        clientPhone: data.clientPhone,
        clientAddress: data.clientAddress,
        projectManagerName: data.projectManagerName,
        projectManagerPhone: data.projectManagerPhone,
        permitNeeded: data.permitNeeded,
        governmentContract: data.governmentContract,
        // Solicitation number only travels with government contracts; a
        // toggled-off quote never keeps a stale number around.
        solicitationNumber: data.governmentContract ? data.solicitationNumber.trim() : "",
        commercial: data.commercial,
        scopeOfWork: data.scopeOfWork,
        additionalNotes: data.additionalNotes,
        deposits: {
          scheduling: data.depositScheduling,
          commencement: data.depositCommencement,
          completion: data.depositCompletion,
        },
      });

      createMutation.mutate(
        {
          data: {
            title: `Quote - ${data.clientName}`,
            clientId: clientId!,
            status: mode === "draft" ? "draft" : "published",
            lineItems: lineItemsWithTotals,
            taxRate: data.taxRate / 100,
            notes: quoteMetadata,
          },
        },
        {
          onSuccess: async (newEstimate: any) => {
            trackEvent("quote_created", { status: mode === "draft" ? "draft" : "published" });
            queryClient.invalidateQueries({ queryKey: getListEstimatesQueryKey() });

            if (pendingPhotos.length > 0 && newEstimate?.id) {
              try {
                // Roll the optimistic-concurrency token forward as each photo
                // mutation returns a fresh updatedAt — start from the just-
                // created estimate's updatedAt.
                let currentUpdatedAt: string | undefined = newEstimate?.updatedAt;
                if (!currentUpdatedAt) {
                  throw new Error("Created quote is missing updatedAt");
                }
                const formData = new FormData();
                for (const f of pendingPhotos) formData.append("photos", f);
                formData.append("expectedUpdatedAt", currentUpdatedAt);
                const photoRes = await fetch(`${BASE}/api/estimates/${newEstimate.id}/photos/upload`, {
                  method: "POST",
                  credentials: "include",
                  body: formData,
                });
                if (!photoRes.ok) {
                  let msg = `HTTP ${photoRes.status}`;
                  try {
                    const errData = await photoRes.json();
                    if (errData?.error) msg = String(errData.error);
                  } catch {}
                  throw new Error(msg);
                }
                const uploadData = await photoRes.json().catch(() => ({}));
                if (typeof uploadData?.updatedAt === "string") currentUpdatedAt = uploadData.updatedAt;
                const added: Array<{ driveFileId?: string; inputIndex?: number }> = Array.isArray(uploadData?.added) ? uploadData.added : [];
                for (let i = 0; i < added.length; i += 1) {
                  const driveFileId = added[i]?.driveFileId;
                  // Map caption back via inputIndex (server-supplied) so partial
                  // upload failures don't shift captions onto the wrong photo.
                  const captionIdx = typeof added[i]?.inputIndex === "number" ? added[i].inputIndex! : i;
                  const caption = (pendingPhotoCaptions[captionIdx] ?? "").trim();
                  if (!driveFileId || !caption || !currentUpdatedAt) continue;
                  try {
                    const captionRes = await fetch(
                      `${BASE}/api/estimates/${newEstimate.id}/photos/${encodeURIComponent(driveFileId)}`,
                      {
                        method: "PATCH",
                        credentials: "include",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ caption, expectedUpdatedAt: currentUpdatedAt }),
                      },
                    );
                    const captionData = await captionRes.json().catch(() => ({}));
                    if (typeof captionData?.updatedAt === "string") {
                      currentUpdatedAt = captionData.updatedAt;
                    } else if (typeof captionData?.current?.updatedAt === "string") {
                      currentUpdatedAt = captionData.current.updatedAt;
                    }
                  } catch (captionErr) {
                    console.error("Failed to save caption for uploaded photo:", captionErr);
                  }
                }
              } catch (photoErr) {
                console.error("Failed to upload pending quote photos:", photoErr);
                toast({
                  title: t("quote.photoUploadFailed"),
                  description: photoErr instanceof Error ? photoErr.message : undefined,
                  variant: "destructive",
                });
              }
            }

            try {
              await fetch(`${BASE}/api/leads/from-quote`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Idempotency-Key": idempotencyKey,
                },
                credentials: "include",
                body: JSON.stringify({
                  firstName,
                  lastName,
                  email: data.clientEmail,
                  phone: data.clientPhone,
                  address: data.clientAddress,
                  projectType: "",
                  estimatedValue: String(total),
                  notes: [data.scopeOfWork, data.additionalNotes].filter(Boolean).join("\n\n") || "",
                  clientId: clientId,
                  rccNumber: newEstimate.estimateNumber || "",
                }),
              });
            } catch {}

            toast({ title: t("quote.createdToast") });
            finishSubmission();
            setLocation(`/view-quote/${newEstimate.id}`);
          },
          onError: () => {
            toast({ title: t("quote.createFailed"), variant: "destructive" });
            finishSubmission();
          },
        }
      );
    } catch {
      toast({ title: t("quote.createFailed"), variant: "destructive" });
      finishSubmission();
    }
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full max-w-4xl mx-auto pb-12">
      <div className="flex items-center gap-3 mb-6 flex-wrap">
        <Button variant="ghost" size="icon" className="rounded-xl" onClick={() => setLocation("/")}>
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <h1 className="text-2xl font-display font-bold text-foreground">{t("quote.newQuote")}</h1>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setCalcOpen(true)}
            data-testid="button-open-concrete-calculator"
          >
            <Calculator className="h-4 w-4" /> {t("quote.concreteCalculator")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setStairCalcOpen(true)}
            data-testid="button-open-stair-calculator"
          >
            <Calculator className="h-4 w-4" /> {t("quote.stairCalculator")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setVeneerCalcOpen(true)}
            data-testid="button-open-veneer-calculator"
          >
            <Calculator className="h-4 w-4" /> {t("quote.veneerCalculator")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setTuckCalcOpen(true)}
            data-testid="button-open-tuck-point-calculator"
          >
            <Calculator className="h-4 w-4" /> {t("quote.tuckPointCalculator")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setBlockBrickCalcOpen(true)}
            data-testid="button-open-block-brick-calculator"
          >
            <Calculator className="h-4 w-4" /> {t("quote.blockBrickCalculator")}
          </Button>
        </div>
      </div>

      <ConcreteCalculatorDialog
        open={calcOpen}
        onOpenChange={setCalcOpen}
        onAddToQuote={(item) => {
          const current = form.getValues("lineItems") || [];
          const onlyEmpty =
            current.length === 1 && !current[0].description?.trim() && !current[0].price;
          if (onlyEmpty) {
            form.setValue("lineItems", [item], { shouldDirty: true, shouldValidate: true });
          } else {
            append(item);
          }
          toast({ title: t("quote.addedToQuote"), description: item.description });
        }}
      />

      <StairCalculatorDialog
        open={stairCalcOpen}
        onOpenChange={setStairCalcOpen}
        onAddToQuote={(item) => {
          const current = form.getValues("lineItems") || [];
          const onlyEmpty =
            current.length === 1 && !current[0].description?.trim() && !current[0].price;
          if (onlyEmpty) {
            form.setValue("lineItems", [item], { shouldDirty: true, shouldValidate: true });
          } else {
            append(item);
          }
          toast({ title: t("quote.addedToQuote"), description: item.description });
        }}
      />

      <VeneerCalculatorDialog
        open={veneerCalcOpen}
        onOpenChange={setVeneerCalcOpen}
        onAddToQuote={(item) => {
          const current = form.getValues("lineItems") || [];
          const onlyEmpty =
            current.length === 1 && !current[0].description?.trim() && !current[0].price;
          if (onlyEmpty) {
            form.setValue("lineItems", [item], { shouldDirty: true, shouldValidate: true });
          } else {
            append(item);
          }
          // Veneer material is quoted at a fixed price — make sure the quote
          // carries the disclaimer (once, even if the calculator is used twice).
          const notes = form.getValues("additionalNotes") || "";
          if (!notes.includes(VENEER_FIXED_PRICE_NOTE)) {
            form.setValue(
              "additionalNotes",
              notes.trim() ? `${notes.trimEnd()}\n\n${VENEER_FIXED_PRICE_NOTE}` : VENEER_FIXED_PRICE_NOTE,
              { shouldDirty: true },
            );
          }
          toast({ title: t("quote.addedToQuote"), description: item.description });
        }}
      />

      <TuckPointCalculatorDialog
        open={tuckCalcOpen}
        onOpenChange={setTuckCalcOpen}
        onAddToQuote={(item) => {
          const current = form.getValues("lineItems") || [];
          const onlyEmpty =
            current.length === 1 && !current[0].description?.trim() && !current[0].price;
          if (onlyEmpty) {
            form.setValue("lineItems", [item], { shouldDirty: true, shouldValidate: true });
          } else {
            append(item);
          }
          toast({ title: t("quote.addedToQuote"), description: item.description });
        }}
      />

      <BlockBrickCalculatorDialog
        open={blockBrickCalcOpen}
        onOpenChange={setBlockBrickCalcOpen}
        onAddToQuote={(item) => {
          const current = form.getValues("lineItems") || [];
          const onlyEmpty =
            current.length === 1 && !current[0].description?.trim() && !current[0].price;
          if (onlyEmpty) {
            form.setValue("lineItems", [item], { shouldDirty: true, shouldValidate: true });
          } else {
            append(item);
          }
          toast({ title: t("quote.addedToQuote"), description: item.description });
        }}
      />

      <form onSubmit={form.handleSubmit(onSubmit)}>
        <div className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden">
          <div className="bg-[#5C1A0B] text-white px-6 py-5 flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-3">
              <FileText className="h-5 w-5 text-white/80" />
              <span className="text-lg font-display font-bold tracking-tight">{t("quote.rccQuote")}</span>
            </div>
            <Input
              type="date"
              {...form.register("date")}
              className="bg-white/10 border-white/20 text-white h-9 w-40 text-sm [color-scheme:dark]"
            />
          </div>

          <div className="p-6 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("quote.client")}</h3>
                <Input
                  {...form.register("clientName", { required: true })}
                  placeholder={t("quote.name")}
                  className="rounded-xl bg-background"
                />
                <Input
                  type="email"
                  {...form.register("clientEmail")}
                  placeholder={t("common.email")}
                  className="rounded-xl bg-background"
                />
                <Input
                  type="tel"
                  {...form.register("clientPhone", {
                    onChange: (e) => { e.target.value = formatPhone(e.target.value); }
                  })}
                  placeholder={t("quote.phonePlaceholder")}
                  className="rounded-xl bg-background"
                />
                <Input
                  {...form.register("clientAddress")}
                  placeholder={t("common.address")}
                  className="rounded-xl bg-background"
                />
              </div>

              <div className="space-y-3">
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("common.role.project_manager")}</h3>
                {projectManagers && projectManagers.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      const pm = projectManagers.find((p) => String(p.id) === e.target.value);
                      if (!pm) return;
                      form.setValue("projectManagerName", pm.name, { shouldDirty: true });
                      form.setValue("projectManagerPhone", pm.phone ? formatPhone(pm.phone) : "", { shouldDirty: true });
                    }}
                    className="w-full h-10 rounded-xl border border-input bg-background px-3 text-sm"
                    data-testid="select-project-manager"
                  >
                    <option value="">{t("quote.selectPM")}</option>
                    {projectManagers.map((pm) => (
                      <option key={pm.id} value={pm.id}>{pm.name}</option>
                    ))}
                  </select>
                )}
                <Input
                  {...form.register("projectManagerName", { required: true })}
                  placeholder={t("quote.name")}
                  className="rounded-xl bg-background"
                />
                <Input
                  type="tel"
                  {...form.register("projectManagerPhone", {
                    onChange: (e) => { e.target.value = formatPhone(e.target.value); }
                  })}
                  placeholder={t("quote.phonePlaceholder")}
                  className="rounded-xl bg-background"
                />
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2.5 cursor-pointer">
                  <span className="text-sm font-medium">{t("quote.permitNeeded")}</span>
                  <Switch
                    checked={!!form.watch("permitNeeded")}
                    onCheckedChange={(v) => form.setValue("permitNeeded", v, { shouldDirty: true })}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2.5 cursor-pointer">
                  <span className="text-sm font-medium">{t("quote.governmentContract")}</span>
                  <Switch
                    checked={!!form.watch("governmentContract")}
                    onCheckedChange={(v) => form.setValue("governmentContract", v, { shouldDirty: true })}
                  />
                </label>
                {form.watch("governmentContract") && (
                  <div className="space-y-1 rounded-xl border border-border bg-background px-3 py-2.5">
                    <span className="text-xs font-medium text-muted-foreground">{t("quote.solicitationNumber")}</span>
                    <Input
                      {...form.register("solicitationNumber", {
                        validate: (v) =>
                          !form.getValues("governmentContract") || (v ?? "").trim().length > 0,
                      })}
                      placeholder={t("quote.solicitationPlaceholder")}
                      className="rounded-xl bg-background"
                      data-testid="input-solicitation-number"
                    />
                    {form.formState.errors.solicitationNumber && (
                      <p className="text-xs text-destructive" data-testid="error-solicitation-number">
                        {t("quote.solicitationRequired")}
                      </p>
                    )}
                  </div>
                )}
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2.5 cursor-pointer">
                  <span className="text-sm font-medium">{t("quote.commercial")}</span>
                  <Switch
                    checked={!!form.watch("commercial")}
                    onCheckedChange={(v) => form.setValue("commercial", v, { shouldDirty: true })}
                  />
                </label>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("quote.scopeOfWork")}</h3>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="rounded-xl text-xs gap-1.5"
                  onClick={handleAiSuggest}
                  disabled={aiLoading}
                >
                  {aiLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                  {aiLoading ? t("quote.generating") : t("quote.aiSuggest")}
                </Button>
              </div>
              <Textarea
                {...form.register("scopeOfWork", { required: true })}
                placeholder={t("quote.scopePlaceholder")}
                className="min-h-[100px] rounded-xl bg-background resize-y"
              />
              {aiSuggestion && (
                <div className="border border-primary/30 bg-primary/5 rounded-xl p-4 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-primary uppercase tracking-wider">
                    <Sparkles className="h-3.5 w-3.5" /> {t("quote.aiSuggestion")}
                  </div>
                  <p className="text-sm text-foreground leading-relaxed">{aiSuggestion}</p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="rounded-xl text-xs gap-1.5"
                      onClick={() => {
                        form.setValue("scopeOfWork", aiSuggestion);
                        setAiSuggestion(null);
                      }}
                    >
                      <Check className="h-3 w-3" /> {t("quote.useThis")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="rounded-xl text-xs gap-1.5"
                      onClick={() => setAiSuggestion(null)}
                    >
                      <X className="h-3 w-3" /> {t("quote.keepMine")}
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("quote.pricing")}</h3>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="rounded-xl"
                  onClick={() => append({ description: "", price: 0 })}
                >
                  <Plus className="h-4 w-4 mr-1" /> {t("quote.addItem")}
                </Button>
              </div>

              <div className="border border-border/50 rounded-xl overflow-hidden">
                <div className="grid grid-cols-[1fr_150px_40px] gap-0 bg-muted/50 px-4 py-2 text-xs font-semibold text-muted-foreground uppercase">
                  <span>{t("form.description")}</span>
                  <span className="text-right">{t("form.price")}</span>
                  <span></span>
                </div>
                {fields.map((field, index) => {
                  return (
                    <div
                      key={field.id}
                      className="grid grid-cols-[1fr_150px_40px] gap-0 px-4 py-2 border-t border-border/30 items-center"
                    >
                      <Input
                        {...form.register(`lineItems.${index}.description` as const)}
                        placeholder={t("quote.serviceOrProduct")}
                        className="border-0 bg-transparent shadow-none focus-visible:ring-0 px-0 h-9"
                      />
                      <Input
                        type="number"
                        step="0.01"
                        {...form.register(`lineItems.${index}.price` as const, { valueAsNumber: true })}
                        placeholder="0.00"
                        className="border-0 bg-transparent shadow-none focus-visible:ring-0 text-right h-9"
                      />
                      {fields.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:text-destructive"
                          onClick={() => remove(index)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="flex justify-end">
                <div className="w-full sm:w-72 space-y-2 bg-muted/30 rounded-xl p-4">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t("quote.subtotal")}</span>
                    <span className="font-medium">{formatCurrency(subtotal)}</span>
                  </div>
                  <div className="flex justify-between text-sm items-center gap-4">
                    <span className="text-muted-foreground whitespace-nowrap">{t("quote.taxRatePct")}</span>
                    <Input
                      type="number"
                      step="0.1"
                      {...form.register("taxRate", { valueAsNumber: true })}
                      className="h-8 text-right bg-background w-24 rounded-lg"
                    />
                  </div>
                  {taxAmount > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t("quote.tax")}</span>
                      <span className="font-medium">{formatCurrency(taxAmount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-xl font-bold font-display pt-3 border-t border-border">
                    <span>{t("form.total")}</span>
                    <span className="text-[#5C1A0B]">{formatCurrency(total)}</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("quote.deposits")}</h3>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t("quote.schedulingPct")}</label>
                  <Input
                    type="number"
                    {...form.register("depositScheduling", { valueAsNumber: true })}
                    className="rounded-xl bg-background"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t("quote.startPct")}</label>
                  <Input
                    type="number"
                    {...form.register("depositCommencement", { valueAsNumber: true })}
                    className="rounded-xl bg-background"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t("quote.completionPct")}</label>
                  <Input
                    type="number"
                    {...form.register("depositCompletion", { valueAsNumber: true })}
                    className="rounded-xl bg-background"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("form.notes")}</h3>
              <Textarea
                {...form.register("additionalNotes")}
                placeholder={t("quote.notesPlaceholder")}
                className="min-h-[80px] rounded-xl bg-background resize-y"
              />
            </div>

            <div className="pt-2 border-t border-border/40">
              <QuotePhotosSection
                estimateId={null}
                pendingFiles={pendingPhotos}
                onPendingFilesChange={(files) => {
                  setPendingPhotos(files);
                  setPendingPhotoCaptions((prev) => files.map((_, i) => prev[i] ?? ""));
                }}
                pendingCaptions={pendingPhotoCaptions}
                onPendingCaptionsChange={setPendingPhotoCaptions}
              />
            </div>
          </div>

          <div className="p-6 border-t border-border/50 bg-muted/20 flex justify-between items-center gap-3 flex-wrap">
            <Button type="button" variant="outline" className="rounded-xl h-11" onClick={() => setLocation("/")}>
              {t("common.cancel")}
            </Button>
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                type="submit"
                name="action"
                value="draft"
                variant="outline"
                disabled={isSubmitting}
                className="rounded-xl h-11 px-6"
                data-testid="button-save-as-draft"
              >
                {isSubmitting && submitMode === "draft" ? t("quote.savingDraft") : t("quote.saveAsDraft")}
              </Button>
              <Button
                type="submit"
                name="action"
                value="publish"
                disabled={isSubmitting}
                className="rounded-xl h-11 bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white px-8"
                data-testid="button-publish-quote"
              >
                {isSubmitting && submitMode === "publish" ? t("quote.publishing") : t("quote.publish")}
              </Button>
            </div>
          </div>
        </div>
      </form>
    </motion.div>
  );
}
