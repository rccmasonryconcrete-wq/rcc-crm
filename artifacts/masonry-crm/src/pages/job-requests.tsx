import { useState, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { 
  MapPin, 
  CalendarDays, 
  CheckCircle2, 
  XCircle, 
  Clock, 
  Briefcase,
  User,
  AlertTriangle
} from "lucide-react";
import { 
  useListJobRequests, 
  getListJobRequestsQueryKey, 
  useAcceptJobRequest, 
  useDenyJobRequest,
  type AdminJobRequest 
} from "@workspace/api-client-react";

export default function JobRequests() {
  const t = useT();
  const { formatNumber, formatDate } = useLocaleFormatters();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: requests, isLoading, isError, refetch } = useListJobRequests();
  const acceptMutation = useAcceptJobRequest();
  const denyMutation = useDenyJobRequest();

  const [processingId, setProcessingId] = useState<number | null>(null);

  const handleAccept = useCallback((req: AdminJobRequest) => {
    setProcessingId(req.id);
    acceptMutation.mutate({ requestId: req.id }, {
      onSuccess: () => {
        toast({ 
          title: t("jobRequests.accepted"), 
          description: t("jobRequests.acceptedBody", { worker: req.workerName }) 
        });
        queryClient.setQueryData(getListJobRequestsQueryKey(), (old: AdminJobRequest[] | undefined) => {
          if (!old) return old;
          return old.map(r => r.id === req.id ? { ...r, status: "accepted", decidedAt: new Date().toISOString() } : r);
        });
        queryClient.invalidateQueries({ queryKey: getListJobRequestsQueryKey() });
      },
      onError: () => {
        toast({ variant: "destructive", title: t("jobRequests.actionFailed") });
        setProcessingId(null);
      },
      onSettled: () => setProcessingId(null)
    });
  }, [acceptMutation, queryClient, t, toast]);

  const handleDeny = useCallback((req: AdminJobRequest) => {
    setProcessingId(req.id);
    denyMutation.mutate({ requestId: req.id }, {
      onSuccess: () => {
        toast({ 
          title: t("jobRequests.denied"), 
          description: t("jobRequests.deniedBody") 
        });
        queryClient.setQueryData(getListJobRequestsQueryKey(), (old: AdminJobRequest[] | undefined) => {
          if (!old) return old;
          return old.map(r => r.id === req.id ? { ...r, status: "denied", decidedAt: new Date().toISOString() } : r);
        });
        queryClient.invalidateQueries({ queryKey: getListJobRequestsQueryKey() });
      },
      onError: () => {
        toast({ variant: "destructive", title: t("jobRequests.actionFailed") });
        setProcessingId(null);
      },
      onSettled: () => setProcessingId(null)
    });
  }, [denyMutation, queryClient, t, toast]);

  if (isLoading) {
    return (
      <div className="flex flex-col flex-1 h-full animate-in fade-in duration-500">
        <PageHeader 
          title={t("jobRequests.title")} 
          description={t("jobRequests.subtitle")}
        />
        <div className="flex flex-1 items-center justify-center p-8">
          <Spinner className="size-8 text-primary" />
        </div>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex flex-col flex-1 h-full">
        <PageHeader 
          title={t("jobRequests.title")} 
          description={t("jobRequests.subtitle")}
        />
        <div className="p-8 max-w-xl mx-auto w-full mt-12">
          <Card className="border-destructive/20 bg-destructive/5 shadow-none">
            <CardContent className="pt-6 flex flex-col items-center text-center gap-4">
              <AlertTriangle className="size-10 text-destructive/80" />
              <div className="space-y-1">
                <h3 className="font-semibold text-lg">{t("jobRequests.loadFailed")}</h3>
              </div>
              <Button onClick={() => refetch()} variant="outline">{t("jobRequests.retry")}</Button>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (!requests || requests.length === 0) {
    return (
      <div className="flex flex-col flex-1 h-full animate-in fade-in duration-500">
        <PageHeader 
          title={t("jobRequests.title")} 
          description={t("jobRequests.subtitle")}
        />
        <Empty className="mt-8 bg-card border-card-border shadow-sm">
          <EmptyMedia variant="icon">
            <Briefcase />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{t("jobRequests.empty.title")}</EmptyTitle>
            <EmptyDescription>{t("jobRequests.empty.body")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  // Sort: Pending first, then by date desc
  const sortedRequests = [...requests].sort((a, b) => {
    if (a.status === "pending" && b.status !== "pending") return -1;
    if (b.status === "pending" && a.status !== "pending") return 1;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  return (
    <div className="flex flex-col flex-1 h-full animate-in fade-in duration-500 pb-12">
      <PageHeader 
        title={t("jobRequests.title")} 
        description={t("jobRequests.subtitle")}
      />

      <div className="mt-2">
        {/* Desktop View */}
        <div className="hidden md:block bg-card rounded-xl border shadow-sm overflow-hidden">
          <Table>
            <TableHeader className="bg-muted/30">
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-[30%]">{t("jobRequests.job")}</TableHead>
                <TableHead className="w-[20%]">{t("jobRequests.worker")}</TableHead>
                <TableHead className="w-[20%]">{t("jobRequests.pricing")}</TableHead>
                <TableHead className="w-[15%]">{t("jobRequests.requested")}</TableHead>
                <TableHead className="w-[10%]">{t("jobRequests.status")}</TableHead>
                <TableHead className="text-right sr-only">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedRequests.map((req) => (
                <TableRow key={req.id} className="group">
                  <TableCell className="align-top py-4">
                    <div className="font-medium text-foreground">{req.jobTitle}</div>
                    {(req.city || req.startDate) && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground mt-1.5">
                        {req.city && (
                          <span className="flex items-center gap-1">
                            <MapPin className="size-3" />
                            {req.city}{req.state ? `, ${req.state}` : ""}
                          </span>
                        )}
                        {req.startDate && (
                          <span className="flex items-center gap-1">
                            <CalendarDays className="size-3" />
                            {formatDate(req.startDate, { month: "short", day: "numeric", year: "numeric" })}
                          </span>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="align-top py-4">
                    <div className="flex items-center gap-2">
                      <User className="size-4 text-muted-foreground shrink-0" />
                      <span className="font-medium text-foreground">{req.workerName}</span>
                    </div>
                  </TableCell>
                  <TableCell className="align-top py-4">
                    {req.pricingChoice === "own_bid" ? (
                      <div className="font-medium text-emerald-700 dark:text-emerald-400">
                        {t("jobRequests.bidAmount", { 
                          amount: formatNumber(req.ownBidAmount || 0, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) 
                        })}
                      </div>
                    ) : (
                      <div className="text-muted-foreground">
                        {t("jobRequests.companyPricing")}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="align-top text-muted-foreground text-sm py-4">
                    {formatDate(req.createdAt, { month: "short", day: "numeric" })}
                  </TableCell>
                  <TableCell className="align-top py-4">
                    <StatusBadge status={req.status} t={t} />
                  </TableCell>
                  <TableCell className="align-top text-right py-4">
                    <ActionButtons 
                      req={req} 
                      isProcessing={processingId === req.id} 
                      onAccept={() => handleAccept(req)} 
                      onDeny={() => handleDeny(req)}
                      t={t}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        {/* Mobile View */}
        <div className="md:hidden flex flex-col gap-4">
          {sortedRequests.map(req => (
            <Card key={req.id} className="overflow-hidden shadow-sm border-card-border">
              <CardContent className="p-4 flex flex-col gap-4">
                <div className="flex justify-between items-start gap-4">
                  <div className="min-w-0">
                    <div className="font-semibold text-foreground truncate">{req.jobTitle}</div>
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-1">
                      <User className="size-3 shrink-0" />
                      <span className="truncate">{req.workerName}</span>
                    </div>
                    
                    {(req.city || req.startDate) && (
                      <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-xs text-muted-foreground mt-2">
                        {req.city && (
                           <span className="flex items-center gap-1">
                             <MapPin className="size-3 shrink-0" />
                             <span className="truncate">{req.city}{req.state ? `, ${req.state}` : ""}</span>
                           </span>
                        )}
                        {req.startDate && (
                           <span className="flex items-center gap-1">
                             <CalendarDays className="size-3 shrink-0" />
                             <span>{formatDate(req.startDate, { month: "short", day: "numeric", year: "numeric" })}</span>
                           </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0 mt-0.5">
                    <StatusBadge status={req.status} t={t} />
                  </div>
                </div>
                
                <div className="bg-muted/30 p-3 rounded-lg border border-border/50 flex justify-between items-center gap-4">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground font-medium uppercase tracking-wider">{t("jobRequests.pricing")}</span>
                    <span className="font-medium text-sm">
                      {req.pricingChoice === "own_bid" ? (
                        <span className="text-emerald-700 dark:text-emerald-400">
                          {t("jobRequests.bidAmount", { 
                            amount: formatNumber(req.ownBidAmount || 0, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) 
                          })}
                        </span>
                      ) : (
                        <span className="text-foreground">{t("jobRequests.companyPricing")}</span>
                      )}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1 text-right">
                    <span className="text-xs text-muted-foreground font-medium uppercase tracking-wider">{t("jobRequests.requested")}</span>
                    <span className="font-medium text-sm text-foreground">
                      {formatDate(req.createdAt, { month: "short", day: "numeric" })}
                    </span>
                  </div>
                </div>
                
                {req.status === "pending" && (
                  <div className="pt-1 flex justify-end">
                    <ActionButtons 
                      req={req} 
                      isProcessing={processingId === req.id} 
                      onAccept={() => handleAccept(req)} 
                      onDeny={() => handleDeny(req)} 
                      t={t}
                    />
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status, t }: { status: AdminJobRequest["status"], t: (k: string) => string }) {
  if (status === "pending") {
    return (
      <Badge variant="outline" className="bg-amber-100/50 text-amber-800 border-amber-200 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-800/50 whitespace-nowrap">
        <Clock className="size-3 mr-1.5" />
        {t("jobRequests.status.pending")}
      </Badge>
    );
  }
  if (status === "accepted") {
    return (
      <Badge variant="outline" className="bg-emerald-100/50 text-emerald-800 border-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-300 dark:border-emerald-800/50 whitespace-nowrap">
        <CheckCircle2 className="size-3 mr-1.5" />
        {t("jobRequests.status.accepted")}
      </Badge>
    );
  }
  if (status === "denied") {
    return (
      <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/20 whitespace-nowrap">
        <XCircle className="size-3 mr-1.5" />
        {t("jobRequests.status.denied")}
      </Badge>
    );
  }
  return null;
}

function ActionButtons({ 
  req, 
  isProcessing, 
  onAccept, 
  onDeny,
  t
}: { 
  req: AdminJobRequest; 
  isProcessing: boolean; 
  onAccept: () => void; 
  onDeny: () => void; 
  t: (k: string) => string;
}) {
  if (req.status !== "pending") return null;

  if (isProcessing) {
    return (
      <Button variant="outline" size="sm" disabled className="w-full sm:w-auto text-muted-foreground bg-muted/50 border-muted">
        <Spinner className="mr-2" />
        {t("jobRequests.deciding")}
      </Button>
    );
  }

  return (
    <div className="flex items-center gap-3 w-full sm:w-auto">
      <Button variant="outline" size="sm" onClick={onDeny} className="flex-1 sm:flex-none">
        {t("jobRequests.deny")}
      </Button>
      <Button variant="default" size="sm" onClick={onAccept} className="flex-1 sm:flex-none">
        {t("jobRequests.accept")}
      </Button>
    </div>
  );
}
