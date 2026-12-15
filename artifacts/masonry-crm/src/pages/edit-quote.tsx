import { useGetEstimate, getListEstimatesQueryKey, getGetEstimateQueryKey, getListLeadsQueryKey, useUpdateEstimate, ApiError, type StaleWriteConflict } from "@workspace/api-client-react";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { useLocation, useRoute } from "wouter";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { Plus, X, ArrowLeft, FileText, Sparkles, Check, Loader2, Calculator, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { useForm, useFieldArray } from "react-hook-form";
import { motion } from "framer-motion";
import { useState, useEffect, useMemo } from "react";
import { QuotePhotosSection, type QuotePhoto } from "@/components/quote-photos-section";
import { ConcreteCalculatorDialog } from "@/components/concrete-calculator-dialog";
import { StairCalculatorDialog } from "@/components/stair-calculator-dialog";
import { VeneerCalculatorDialog } from "@/components/veneer-calculator-dialog";
import { VENEER_FIXED_PRICE_NOTE } from "@/lib/veneerCalc";
import { TuckPointCalculatorDialog } from "@/components/tuck-point-calculator-dialog";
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

export default function EditQuote() {
  const [, params] = useRoute("/edit-quote/:id");
  const [, setLocation] = useLocation();
  const id = Number(params?.id);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useT();
  const { formatCurrency } = useLocaleFormatters();
  const { data: estimate, isLoading } = useGetEstimate(id, { query: { enabled: !!id } });
  const updateEstimateMutation = useUpdateEstimate();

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
  const [initialized, setInitialized] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Tracks which button the admin pressed. Plain "Save Changes" leaves
  // status untouched so editing a published quote doesn't accidentally
  // demote it back to draft. "Publish Quote" only appears when the
  // estimate is currently a draft.
  const [submitMode, setSubmitMode] = useState<"save" | "publish">("save");

  const initialPhotos = useMemo<QuotePhoto[]>(() => {
    if (!estimate) return [];
    let quoteData: any = {};
    try {
      const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
      if (parsed && typeof parsed === "object") quoteData = parsed;
    } catch {}
    const out: QuotePhoto[] = Array.isArray(quoteData.photos)
      ? quoteData.photos
          .filter((p: any) => p && typeof p.driveFileId === "string")
          .map((p: any) => ({
            driveFileId: p.driveFileId,
            fileName: typeof p.fileName === "string" ? p.fileName : "Photo",
            mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
            uploadedAt: typeof p.uploadedAt === "string" ? p.uploadedAt : "",
            source: p.source === "request-info" ? "request-info" : "admin",
            caption: typeof p.caption === "string" && p.caption.trim().length > 0 ? p.caption : undefined,
          }))
      : [];
    const known = new Set(out.map((p) => p.driveFileId));
    if (Array.isArray(quoteData.photosDriveIds)) {
      for (const dId of quoteData.photosDriveIds) {
        if (typeof dId === "string" && dId && !known.has(dId)) {
          out.push({ driveFileId: dId, fileName: "Photo", uploadedAt: "", source: "request-info" });
          known.add(dId);
        }
      }
    }
    return out;
  }, [estimate]);

  const form = useForm<QuoteFormValues>({
    defaultValues: {
      date: new Date().toISOString().split("T")[0],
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
    if (!estimate || initialized) return;

    let quoteData: any = {};
    try {
      const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
      if (parsed && parsed._quoteData) quoteData = parsed;
    } catch {}

    const lineItemsFromEstimate = ((estimate as any).lineItems || []).map((item: any) => ({
      description: item.description || "",
      price: Number(item.total ?? item.unitPrice ?? item.price ?? 0),
    }));

    const est = estimate as any;

    const scopeOfWork = quoteData.scopeOfWork || quoteData.description || "";

    const projectTypeLabel = quoteData.projectType
      ? (lineItemsFromEstimate.length === 0 || (lineItemsFromEstimate.length === 1 && !lineItemsFromEstimate[0].description))
        ? [{ description: quoteData.projectType, price: 0 }]
        : lineItemsFromEstimate
      : lineItemsFromEstimate;

    form.reset({
      date: quoteData.date || (estimate.createdAt ? new Date(estimate.createdAt).toISOString().split("T")[0] : new Date().toISOString().split("T")[0]),
      clientName: quoteData.clientName || est.clientName || "",
      clientEmail: quoteData.clientEmail || est.clientEmail || "",
      clientPhone: quoteData.clientPhone || est.clientPhone || "",
      clientAddress: quoteData.clientAddress || est.clientAddress || "",
      projectManagerName: quoteData.projectManagerName || est.projectManagerName || "",
      projectManagerPhone: quoteData.projectManagerPhone || est.projectManagerPhone || "",
      permitNeeded: !!quoteData.permitNeeded,
      governmentContract: !!quoteData.governmentContract,
      solicitationNumber: typeof quoteData.solicitationNumber === "string" ? quoteData.solicitationNumber : "",
      commercial: !!quoteData.commercial,
      scopeOfWork,
      lineItems: projectTypeLabel.length > 0 ? projectTypeLabel : [{ description: "", price: 0 }],
      taxRate: (est.taxRate || 0) * 100,
      additionalNotes: quoteData.additionalNotes || est.additionalNotes || "",
      depositScheduling: quoteData.deposits?.scheduling ?? 25,
      depositCommencement: quoteData.deposits?.commencement ?? 50,
      depositCompletion: quoteData.deposits?.completion ?? 25,
    });

    setInitialized(true);
  }, [estimate, initialized, form]);

  const watchLineItems = form.watch("lineItems");
  const watchTaxRate = form.watch("taxRate") || 0;

  const subtotal = watchLineItems.reduce((acc, item) => acc + (item.price || 0), 0);
  const taxAmount = subtotal * (watchTaxRate / 100);
  const total = subtotal + taxAmount;

  const [aiSuggestion, setAiSuggestion] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [calcOpen, setCalcOpen] = useState(false);
  const [stairCalcOpen, setStairCalcOpen] = useState(false);
  const [veneerCalcOpen, setVeneerCalcOpen] = useState(false);
  const [tuckCalcOpen, setTuckCalcOpen] = useState(false);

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
        // /api/ai/* sits behind requireAuth — without credentials the
        // session cookie isn't sent and every request 401s, which the
        // user only sees as "Couldn't generate suggestion".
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

  const onSubmit = async (data: QuoteFormValues, event?: React.BaseSyntheticEvent) => {
    // Determine the action from the actual button that submitted the
    // form (race-free) instead of an onClick state toggle.
    const submitter = (event?.nativeEvent as SubmitEvent | undefined)?.submitter as HTMLButtonElement | null;
    const mode: "save" | "publish" = submitter?.value === "publish" ? "publish" : "save";
    setSubmitMode(mode);
    setSaving(true);
    try {
      const lineItemsWithTotals = data.lineItems.map((item) => ({
        description: item.description,
        quantity: 1,
        unit: "ea",
        unitPrice: item.price,
        total: item.price,
      }));

      let existingQuoteData: any = {};
      try {
        const parsed = typeof estimate?.notes === "string" ? JSON.parse(estimate.notes) : null;
        if (parsed && parsed._quoteData) existingQuoteData = parsed;
      } catch {}

      const quoteMetadata = JSON.stringify({
        ...existingQuoteData,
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

      if (!estimate?.updatedAt) {
        toast({ title: t("quote.updateFailed"), variant: "destructive" });
        return;
      }

      // Customer-request drafts (submitted via the public /request-info
      // form) must be published through the dedicated POST /publish
      // endpoint, which both flips the status to "pending" AND inserts a
      // row into the leads table using the customer's original submitted
      // contact info. The generic PUT only flips status to "published"
      // and never creates a lead, so a customer-request draft published
      // that way vanishes from the admin app entirely. Detect this by
      // looking for the `_customerRequest: true` flag on the notes blob.
      let isCustomerRequestDraft = false;
      try {
        const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
        if (parsed && parsed._customerRequest === true) isCustomerRequestDraft = true;
      } catch {}
      const useCustomerRequestPublishPath =
        mode === "publish" && isCustomerRequestDraft && (estimate as any)?.status === "draft";

      try {
        await updateEstimateMutation.mutateAsync({
          id,
          data: {
            clientId: estimate.clientId,
            title: `Quote - ${data.clientName}`,
            lineItems: lineItemsWithTotals,
            taxRate: data.taxRate / 100,
            notes: quoteMetadata,
            expectedUpdatedAt: estimate.updatedAt,
            // Only set status when explicitly publishing; otherwise
            // leave it as-is (the backend's PUT requires the full body
            // shape, but `status` is optional and defaults to whatever
            // the row already has). For customer-request drafts we leave
            // status alone here and let the dedicated /publish endpoint
            // flip it (and create the lead) below.
            ...(mode === "publish" && !useCustomerRequestPublishPath ? { status: "published" } : {}),
          },
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const body = err.data as StaleWriteConflict | null;
          if (body?.code === "stale_write") {
            setConflictOpen(true);
            return;
          }
        }
        toast({ title: t("quote.updateFailed"), variant: "destructive" });
        return;
      }

      if (useCustomerRequestPublishPath) {
        try {
          const res = await fetch(`${BASE}/api/estimates/${id}/publish`, {
            method: "POST",
            credentials: "include",
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({} as { error?: string }));
            throw new Error(body?.error || `HTTP ${res.status}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : t("quote.publishErrorFallback");
          toast({ title: t("quote.publishFailed"), description: msg, variant: "destructive" });
          return;
        }
      }

      queryClient.invalidateQueries({ queryKey: getListEstimatesQueryKey() });
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(id) });
      if (mode === "publish") {
        queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey() });
      }
      const savedStatus: "draft" | "published" =
        mode === "publish" || (estimate as any).status === "published" ? "published" : "draft";
      trackEvent("quote_saved", { status: savedStatus });
      toast({ title: mode === "publish" ? t("quote.publishedToast") : t("quote.updatedToast") });
      setLocation(`/view-quote/${id}`);
    } catch {
      toast({ title: t("quote.updateFailed"), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="w-full max-w-4xl mx-auto pb-12 flex items-center justify-center py-24">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full max-w-4xl mx-auto pb-12">
      <div className="flex items-center gap-3 mb-6 flex-wrap">
        <Button variant="ghost" size="icon" className="rounded-xl" onClick={() => setLocation("/estimates")}>
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <h1 className="text-2xl font-display font-bold text-foreground">{t("quote.editQuote")}</h1>
        <span className="text-sm text-muted-foreground">RCC #{(estimate as any)?.estimateNumber}</span>
        {(estimate as any)?.status === "draft" && (
          <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-300">
            {t("quote.draftBadge")}
          </Badge>
        )}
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

      <form onSubmit={form.handleSubmit(onSubmit)}>
        <div className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden">
          <div className="bg-[#5C1A0B] text-white px-6 py-5 flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-3">
              <FileText className="h-5 w-5 text-white/80" />
              <span className="text-lg font-display font-bold tracking-tight">{t("quote.rccQuote")}</span>
              <span className="text-sm text-white/60">#{(estimate as any)?.estimateNumber}</span>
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
                <Input {...form.register("clientName", { required: true })} placeholder={t("quote.name")} className="rounded-xl bg-background" />
                <Input type="email" {...form.register("clientEmail")} placeholder={t("common.email")} className="rounded-xl bg-background" />
                <Input type="tel" {...form.register("clientPhone", { onChange: (e) => { e.target.value = formatPhone(e.target.value); } })} placeholder={t("quote.phonePlaceholder")} className="rounded-xl bg-background" />
                <Input {...form.register("clientAddress")} placeholder={t("common.address")} className="rounded-xl bg-background" />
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
                <Input {...form.register("projectManagerName", { required: true })} placeholder={t("quote.name")} className="rounded-xl bg-background" />
                <Input type="tel" {...form.register("projectManagerPhone", { onChange: (e) => { e.target.value = formatPhone(e.target.value); } })} placeholder={t("quote.phonePlaceholder")} className="rounded-xl bg-background" />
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
                <Button type="button" variant="outline" size="sm" className="rounded-xl text-xs gap-1.5" onClick={handleAiSuggest} disabled={aiLoading}>
                  {aiLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                  {aiLoading ? t("quote.generating") : t("quote.aiSuggest")}
                </Button>
              </div>
              <Textarea {...form.register("scopeOfWork", { required: true })} placeholder={t("quote.scopePlaceholder")} className="min-h-[100px] rounded-xl bg-background resize-y" />
              {aiSuggestion && (
                <div className="border border-primary/30 bg-primary/5 rounded-xl p-4 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-primary uppercase tracking-wider">
                    <Sparkles className="h-3.5 w-3.5" /> {t("quote.aiSuggestion")}
                  </div>
                  <p className="text-sm text-foreground leading-relaxed">{aiSuggestion}</p>
                  <div className="flex gap-2">
                    <Button type="button" size="sm" className="rounded-xl text-xs gap-1.5" onClick={() => { form.setValue("scopeOfWork", aiSuggestion); setAiSuggestion(null); }}>
                      <Check className="h-3 w-3" /> {t("quote.useThis")}
                    </Button>
                    <Button type="button" variant="outline" size="sm" className="rounded-xl text-xs gap-1.5" onClick={() => setAiSuggestion(null)}>
                      <X className="h-3 w-3" /> {t("quote.keepMine")}
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("quote.pricing")}</h3>
                <Button type="button" variant="outline" size="sm" className="rounded-xl" onClick={() => append({ description: "", price: 0 })}>
                  <Plus className="h-4 w-4 mr-1" /> {t("quote.addItem")}
                </Button>
              </div>

              <div className="border border-border/50 rounded-xl overflow-hidden">
                <div className="grid grid-cols-[1fr_150px_40px] gap-0 bg-muted/50 px-4 py-2 text-xs font-semibold text-muted-foreground uppercase">
                  <span>{t("form.description")}</span>
                  <span className="text-right">{t("form.price")}</span>
                  <span></span>
                </div>
                {fields.map((field, index) => (
                  <div key={field.id} className="grid grid-cols-[1fr_150px_40px] gap-0 px-4 py-2 border-t border-border/30 items-center">
                    <Input {...form.register(`lineItems.${index}.description` as const)} placeholder={t("quote.serviceOrProduct")} className="border-0 bg-transparent shadow-none focus-visible:ring-0 px-0 h-9" />
                    <Input type="number" step="0.01" {...form.register(`lineItems.${index}.price` as const, { valueAsNumber: true })} placeholder="0.00" className="border-0 bg-transparent shadow-none focus-visible:ring-0 text-right h-9" />
                    {fields.length > 1 && (
                      <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" onClick={() => remove(index)}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex justify-end">
                <div className="w-full sm:w-72 space-y-2 bg-muted/30 rounded-xl p-4">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t("quote.subtotal")}</span>
                    <span className="font-medium">{formatCurrency(subtotal)}</span>
                  </div>
                  <div className="flex justify-between text-sm items-center gap-4">
                    <span className="text-muted-foreground whitespace-nowrap">{t("quote.taxRatePct")}</span>
                    <Input type="number" step="0.1" {...form.register("taxRate", { valueAsNumber: true })} className="h-8 text-right bg-background w-24 rounded-lg" />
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
                  <Input type="number" {...form.register("depositScheduling", { valueAsNumber: true })} className="rounded-xl bg-background" />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t("quote.startPct")}</label>
                  <Input type="number" {...form.register("depositCommencement", { valueAsNumber: true })} className="rounded-xl bg-background" />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground block mb-1">{t("quote.completionPct")}</label>
                  <Input type="number" {...form.register("depositCompletion", { valueAsNumber: true })} className="rounded-xl bg-background" />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("form.notes")}</h3>
              <Textarea {...form.register("additionalNotes")} placeholder={t("quote.notesPlaceholder")} className="min-h-[80px] rounded-xl bg-background resize-y" />
            </div>

            <div className="pt-2 border-t border-border/40">
              <QuotePhotosSection estimateId={id} initialPhotos={initialPhotos} estimateUpdatedAt={estimate?.updatedAt} />
            </div>
          </div>

          <div className="p-6 border-t border-border/50 bg-muted/20 flex justify-between items-center gap-3 flex-wrap">
            <Button type="button" variant="outline" className="rounded-xl h-11" onClick={() => setLocation("/estimates")}>{t("common.cancel")}</Button>
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                type="submit"
                name="action"
                value="save"
                variant="outline"
                disabled={saving}
                className="rounded-xl h-11 px-6"
                data-testid="button-save-changes"
              >
                {saving && submitMode === "save" ? t("quote.saving") : t("btn.saveChanges")}
              </Button>
              {(estimate as any)?.status === "draft" && (
                <Button
                  type="submit"
                  name="action"
                  value="publish"
                  disabled={saving}
                  className="rounded-xl h-11 bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white px-8 gap-1.5"
                  data-testid="button-publish-quote"
                >
                  <Send className="h-4 w-4" />
                  {saving && submitMode === "publish" ? t("quote.publishing") : t("quote.publish")}
                </Button>
              )}
            </div>
          </div>
        </div>
      </form>

      <AlertDialog open={conflictOpen} onOpenChange={setConflictOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("quote.conflictTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("quote.conflictBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction
              disabled={reloading}
              onClick={async (e) => {
                e.preventDefault();
                setReloading(true);
                try {
                  await queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(id) });
                  setInitialized(false);
                } finally {
                  setReloading(false);
                  setConflictOpen(false);
                }
              }}
            >
              {reloading ? t("quote.reloading") : t("quote.reloadLatest")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}
