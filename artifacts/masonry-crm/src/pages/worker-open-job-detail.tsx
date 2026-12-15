import { useEffect, useMemo } from "react";
import { useLocation, useParams, Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Form, FormField, FormItem, FormLabel, FormControl, FormMessage, FormDescription } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ArrowLeft,
  MapPin,
  CalendarDays,
  Briefcase,
  Layers,
  Ruler,
  Truck,
  Lock,
  Hammer,
  FileText
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { 
  useGetWorkerOpenJob, 
  useCreateWorkerJobRequest,
  getListWorkerOpenJobsQueryKey,
  getGetWorkerOpenJobQueryKey,
  getListWorkerJobRequestsQueryKey
} from "@workspace/api-client-react";

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

function formatDate(value: string | null | undefined, locale: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "accepted":
      return "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-800";
    case "denied":
      return "bg-destructive/10 text-destructive border-transparent dark:bg-destructive/20 dark:text-destructive-foreground";
    case "pending":
      return "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800";
    default:
      return "bg-muted text-muted-foreground border-transparent";
  }
}

function makeRequestSchema(bidRequiredMessage: string) {
  return z.object({
    pricingChoice: z.enum(["company_pricing", "own_bid"]),
    ownBidAmount: z.string().optional()
  }).refine(data => {
    if (data.pricingChoice === "own_bid") {
      const amount = Number(data.ownBidAmount);
      return Number.isFinite(amount) && amount > 0;
    }
    return true;
  }, { message: bidRequiredMessage, path: ["ownBidAmount"] });
}

type FormValues = z.infer<ReturnType<typeof makeRequestSchema>>;

export default function WorkerOpenJobDetail() {
  const [, navigate] = useLocation();
  const params = useParams();
  const jobId = parseInt(params.jobId || "0");
  const t = useT();
  const locale = getCurrentLocale();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const requestSchema = useMemo(
    () => makeRequestSchema(t("openJobs.request.bidRequired")),
    [t],
  );

  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: job, isLoading, error } = useGetWorkerOpenJob(jobId, {
    query: { enabled: jobId > 0, queryKey: getGetWorkerOpenJobQueryKey(jobId) },
    request: { headers: authHeaders() }
  });

  const createRequest = useCreateWorkerJobRequest({
    request: { headers: authHeaders() },
  });

  const form = useForm<FormValues>({
    resolver: zodResolver(requestSchema),
    defaultValues: {
      pricingChoice: "company_pricing",
      ownBidAmount: "",
    }
  });

  const watchPricingChoice = form.watch("pricingChoice");

  const onSubmit = (data: FormValues) => {
    const ownBidAmount = data.pricingChoice === "own_bid" ? Number(data.ownBidAmount) : undefined;

    createRequest.mutate({
      jobId,
      data: {
        pricingChoice: data.pricingChoice,
        ...(data.pricingChoice === "own_bid" ? { ownBidAmount } : {})
      }
    }, {
      onSuccess: (createdRequest) => {
        queryClient.setQueryData(
          getGetWorkerOpenJobQueryKey(jobId),
          (current: typeof job | undefined) => current
            ? { ...current, latestRequestStatus: createdRequest.status }
            : current,
        );
        queryClient.invalidateQueries({ queryKey: getListWorkerOpenJobsQueryKey() });
        queryClient.invalidateQueries({ queryKey: getListWorkerJobRequestsQueryKey() });
        queryClient.invalidateQueries({
          queryKey: getGetWorkerOpenJobQueryKey(jobId),
          refetchType: "none",
        });
        toast({ description: t("openJobs.request.success") });
      },
      onError: (err) => {
        toast({ 
          variant: "destructive", 
          description: err instanceof Error ? err.message : t("openJobs.request.failed") 
        });
      }
    });
  };

  if (isLoading) {
    return (
      <div className="space-y-4 max-w-2xl mx-auto p-4">
        <Skeleton className="h-8 w-1/3" />
        <Skeleton className="h-64 w-full rounded-2xl" />
        <Skeleton className="h-48 w-full rounded-2xl" />
      </div>
    );
  }

  if (error || !job) {
    return (
      <div className="space-y-4 max-w-2xl mx-auto p-4">
        <Link href="/worker-portal/open-jobs" className="inline-flex items-center text-sm font-medium text-muted-foreground hover:text-foreground transition-colors mb-4">
          <ArrowLeft className="mr-2 h-4 w-4" aria-hidden={true} />
          {t("openJobs.detail.back")}
        </Link>
        <div className="rounded-2xl border bg-card p-6 text-center text-sm text-destructive" data-testid="text-openjob-error">
          {error instanceof Error ? error.message : t("openJobs.loadFailed")}
        </div>
      </div>
    );
  }

  const typeLabel = (job.jobType || "").replace(/-/g, " ");
  const location = [job.city, job.state].filter(Boolean).join(", ") || t("openJobs.locationNotSet");
  const startStr = formatDate(job.startDate, locale);
  const endStr = formatDate(job.endDate, locale);

  return (
    <div className="space-y-6 max-w-2xl mx-auto pb-12" data-testid={`page-openjob-detail-${job.id}`}>
      <div className="flex flex-col gap-4">
        <Link href="/worker-portal/open-jobs" className="inline-flex items-center text-sm font-medium text-muted-foreground hover:text-foreground transition-colors w-fit">
          <ArrowLeft className="mr-2 h-4 w-4" aria-hidden={true} />
          {t("openJobs.detail.back")}
        </Link>
        <h1 className="text-2xl font-bold tracking-tight">
          {t("openJobs.detail.title", { id: job.id })}
        </h1>
      </div>

      <div className="rounded-2xl border bg-primary/5 p-4 border-primary/20">
        <div className="flex items-start gap-3">
          <Lock className="h-5 w-5 text-primary shrink-0 mt-0.5" aria-hidden={true} />
          <div>
            <h2 className="font-semibold text-primary">{t("openJobs.detail.restricted")}</h2>
            <p className="text-sm text-primary/80 mt-1 leading-relaxed">
              {t("openJobs.detail.restrictedBody")}
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border bg-card overflow-hidden shadow-sm">
        <div className="bg-muted/30 px-5 py-4 border-b">
          <h2 className="font-semibold flex items-center gap-2">
            <Briefcase className="h-4 w-4 text-muted-foreground" aria-hidden={true} />
            {t("openJobs.detail.specifications")}
          </h2>
        </div>
        <div className="p-0">
          <dl className="divide-y divide-border/50 text-sm">
            <div className="grid grid-cols-3 gap-4 px-5 py-3">
              <dt className="text-muted-foreground font-medium flex items-center gap-2">
                <MapPin className="h-3.5 w-3.5" aria-hidden={true} />
                {t("openJobs.detail.location")}
              </dt>
              <dd className="col-span-2 font-medium">{location}</dd>
            </div>
            
            <div className="grid grid-cols-3 gap-4 px-5 py-3 bg-muted/5">
              <dt className="text-muted-foreground font-medium flex items-center gap-2">
                <Hammer className="h-3.5 w-3.5" aria-hidden={true} />
                {t("openJobs.detail.type")}
              </dt>
              <dd className="col-span-2 capitalize font-medium">{typeLabel}</dd>
            </div>
            
            <div className="grid grid-cols-3 gap-4 px-5 py-3">
              <dt className="text-muted-foreground font-medium flex items-center gap-2">
                <Layers className="h-3.5 w-3.5" aria-hidden={true} />
                {t("openJobs.detail.phase")}
              </dt>
              <dd className="col-span-2 font-medium capitalize">{job.phase || t("openJobs.detail.notProvided")}</dd>
            </div>
            
            <div className="grid grid-cols-3 gap-4 px-5 py-3 bg-muted/5">
              <dt className="text-muted-foreground font-medium flex items-center gap-2">
                <CalendarDays className="h-3.5 w-3.5" aria-hidden={true} />
                {t("openJobs.detail.start")}
              </dt>
              <dd className="col-span-2 font-medium">{startStr || t("openJobs.detail.notProvided")}</dd>
            </div>
            
            <div className="grid grid-cols-3 gap-4 px-5 py-3">
              <dt className="text-muted-foreground font-medium flex items-center gap-2 text-transparent">
                <CalendarDays className="h-3.5 w-3.5 invisible" aria-hidden={true} />
                <span className="text-muted-foreground">{t("openJobs.detail.end")}</span>
              </dt>
              <dd className="col-span-2 font-medium">{endStr || t("openJobs.detail.notProvided")}</dd>
            </div>

            {job.squareFootage != null && (
              <div className="grid grid-cols-3 gap-4 px-5 py-3 bg-muted/5">
                <dt className="text-muted-foreground font-medium flex items-center gap-2">
                  <Ruler className="h-3.5 w-3.5" aria-hidden={true} />
                  {t("openJobs.detail.squareFeet")}
                </dt>
                <dd className="col-span-2 font-medium">{job.squareFootage.toLocaleString(locale)}</dd>
              </div>
            )}
            
            {job.concreteDepth != null && (
              <div className="grid grid-cols-3 gap-4 px-5 py-3">
                <dt className="text-muted-foreground font-medium flex items-center gap-2 text-transparent">
                  <Ruler className="h-3.5 w-3.5 invisible" aria-hidden={true} />
                  <span className="text-muted-foreground">{t("openJobs.detail.depth")}</span>
                </dt>
                <dd className="col-span-2 font-medium">{job.concreteDepth}"</dd>
              </div>
            )}
            
            {job.concreteMix && (
              <div className="grid grid-cols-3 gap-4 px-5 py-3 bg-muted/5">
                <dt className="text-muted-foreground font-medium flex items-center gap-2">
                  <Truck className="h-3.5 w-3.5" aria-hidden={true} />
                  {t("openJobs.detail.mix")}
                </dt>
                <dd className="col-span-2 font-medium">{job.concreteMix}</dd>
              </div>
            )}

            {job.estimatedYards != null && (
              <div className="grid grid-cols-3 gap-4 px-5 py-3">
                <dt className="text-muted-foreground font-medium flex items-center gap-2 text-transparent">
                  <Truck className="h-3.5 w-3.5 invisible" aria-hidden={true} />
                  <span className="text-muted-foreground">{t("openJobs.detail.yards")}</span>
                </dt>
                <dd className="col-span-2 font-medium">{job.estimatedYards.toLocaleString(locale)}</dd>
              </div>
            )}
          </dl>
        </div>
      </div>

      <div className="rounded-2xl border bg-card overflow-hidden shadow-sm" data-testid="openjob-scope">
        <div className="bg-muted/30 px-5 py-4 border-b">
          <h2 className="font-semibold flex items-center gap-2">
            <FileText className="h-4 w-4 text-muted-foreground" aria-hidden={true} />
            {t("openJobs.detail.scope")}
          </h2>
        </div>
        <div className="px-5 py-4">
          <p className="whitespace-pre-wrap text-sm leading-relaxed">
            {job.scopeOfWork || t("openJobs.detail.notProvided")}
          </p>
        </div>
      </div>

      {job.latestRequestStatus && (
        <div className="rounded-2xl border bg-card p-6 shadow-sm flex flex-col items-center justify-center text-center gap-3">
          <Badge variant="outline" className={`text-base py-1 px-3 ${statusBadgeClass(job.latestRequestStatus)}`} data-testid="badge-request-status">
            {t(`openJobs.status.${job.latestRequestStatus}`)}
          </Badge>
          <p className="text-muted-foreground font-medium">
            {t("openJobs.request.currentStatus", { status: t(`openJobs.status.${job.latestRequestStatus}`) })}
          </p>
        </div>
      )}
      {job.latestRequestStatus !== "pending" && (
        <div className="rounded-2xl border bg-card p-5 sm:p-6 shadow-sm">
          <div className="mb-6">
            <h2 className="text-lg font-bold">{t("openJobs.request")}</h2>
            <p className="text-sm text-muted-foreground mt-1">{t("openJobs.request.subtitle")}</p>
          </div>

          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
              <FormField
                control={form.control}
                name="pricingChoice"
                render={({ field }) => (
                  <FormItem className="space-y-4">
                    <FormLabel className="text-base font-semibold">{t("openJobs.request.title")}</FormLabel>
                    <FormControl>
                      <RadioGroup
                        onValueChange={field.onChange}
                        value={field.value}
                        className="grid grid-cols-1 sm:grid-cols-2 gap-4"
                      >
                        <FormItem className="space-y-0">
                          <FormControl>
                            <RadioGroupItem
                              id="open-job-company-pricing"
                              value="company_pricing"
                              className="peer sr-only"
                              aria-describedby="open-job-company-pricing-description"
                            />
                          </FormControl>
                          <label
                            htmlFor="open-job-company-pricing"
                            className="flex h-full cursor-pointer flex-col items-start gap-2 rounded-xl border-2 border-muted p-4 shadow-sm transition-colors hover:bg-accent/50 peer-data-[state=checked]:border-primary peer-data-[state=checked]:bg-primary/5"
                          >
                            <span className="font-semibold block">{t("openJobs.request.companyPricing")}</span>
                            <span id="open-job-company-pricing-description" className="text-xs text-muted-foreground leading-relaxed">
                              {t("openJobs.request.companyPricingBody")}
                            </span>
                          </label>
                        </FormItem>
                        
                        <FormItem className="space-y-0">
                          <FormControl>
                            <RadioGroupItem
                              id="open-job-own-bid"
                              value="own_bid"
                              className="peer sr-only"
                              aria-describedby="open-job-own-bid-description"
                            />
                          </FormControl>
                          <label
                            htmlFor="open-job-own-bid"
                            className="flex h-full cursor-pointer flex-col items-start gap-2 rounded-xl border-2 border-muted p-4 shadow-sm transition-colors hover:bg-accent/50 peer-data-[state=checked]:border-primary peer-data-[state=checked]:bg-primary/5"
                          >
                            <span className="font-semibold block">{t("openJobs.request.ownBid")}</span>
                            <span id="open-job-own-bid-description" className="text-xs text-muted-foreground leading-relaxed">
                              {t("openJobs.request.ownBidBody")}
                            </span>
                          </label>
                        </FormItem>
                      </RadioGroup>
                    </FormControl>
                  </FormItem>
                )}
              />

              {watchPricingChoice === "own_bid" && (
                <FormField
                  control={form.control}
                  name="ownBidAmount"
                  render={({ field, fieldState }) => (
                    <FormItem className="animate-in fade-in slide-in-from-top-2 duration-200">
                      <FormLabel>{t("openJobs.request.bidAmount")}</FormLabel>
                      <div className="relative mt-2">
                        <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
                          <span className="text-muted-foreground font-medium">$</span>
                        </div>
                        <FormControl>
                          <Input
                            type="number"
                            step="0.01"
                            placeholder={t("openJobs.request.bidPlaceholder")}
                            className="pl-7 h-12 text-lg"
                            {...field}
                          />
                        </FormControl>
                      </div>
                      {fieldState.error && <FormMessage className="text-destructive" />}
                    </FormItem>
                  )}
                />
              )}

              <Button
                type="submit"
                size="lg"
                className="w-full h-14 text-base font-bold rounded-xl"
                disabled={createRequest.isPending}
                data-testid="button-submit-request"
              >
                {createRequest.isPending ? t("openJobs.request.submitting") : t("openJobs.request.submit")}
              </Button>
            </form>
          </Form>
        </div>
      )}
    </div>
  );
}
