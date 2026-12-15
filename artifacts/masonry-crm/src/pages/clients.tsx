import { useState, useEffect, useRef } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useListClients, useCreateClient, useUpdateClient, useDeleteClient, useRestoreClient, getListClientsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateCustomerData } from "@/lib/queryInvalidation";
import { PageHeader } from "@/components/layout";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogTitle, DialogTrigger, DialogFooter } from "@/components/ui/dialog";
import { Plus, Search, MoreHorizontal, Pencil, Trash2, Phone, Mail, Building2, Link2, ExternalLink, Undo2, FolderOpen, FilePlus2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { motion } from "framer-motion";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface ClientJobSummary {
  id: number;
  title: string;
  status: string;
  rccNumber?: string | null;
}

interface Client {
  id: number;
  firstName: string;
  lastName: string;
  company?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  notes?: string | null;
  status: string;
  portalToken?: string | null;
  deletedAt?: string | null;
  jobCount?: number | null;
  jobs?: ClientJobSummary[];
}

const makeClientSchema = (t: (key: string) => string) => z.object({
  firstName: z.string().min(1, t("clients.firstNameRequired")),
  lastName: z.string().min(1, t("clients.lastNameRequired")),
  company: z.string().optional(),
  email: z.string().email(t("clients.invalidEmail")).optional().or(z.literal("")),
  phone: z.string().optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zip: z.string().optional(),
  status: z.string().default("active"),
  notes: z.string().optional()
});

type ClientFormValues = z.infer<ReturnType<typeof makeClientSchema>>;

export default function Clients() {
  const t = useT();
  const [search, setSearch] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  // When true, the table shows soft-deleted clients (with a Restore action)
  // instead of the active list.
  const [showDeleted, setShowDeleted] = useState(false);

  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [, setLocation] = useLocation();

  const { data: clients, isLoading } = useListClients(
    showDeleted ? { search, includeDeleted: "only" } : { search },
  );

  // Resolve a `?clientId=:id` deep link (from a "client has no email"
  // notification): once the client list loads, prefill the search box with
  // that client's name so the list is focused on the record that needs
  // attention. Runs at most once per mount so it never fights the user's
  // own typing afterwards.
  const searchString = useSearch();
  const deepLinkHandled = useRef(false);
  useEffect(() => {
    if (deepLinkHandled.current) return;
    const clientId = Number(new URLSearchParams(searchString).get("clientId"));
    if (!clientId || !clients) return;
    deepLinkHandled.current = true;
    const target = (clients as Client[]).find((c) => c.id === clientId);
    if (target) {
      setSearch([target.firstName, target.lastName].filter(Boolean).join(" "));
    }
  }, [searchString, clients]);
  const createMutation = useCreateClient();
  const updateMutation = useUpdateClient();
  const deleteMutation = useDeleteClient();
  const restoreMutation = useRestoreClient();

  const handleOpenAddLead = (client: Client) => {
    // "Add separate lead" always opens the full Create Quote form (the same
    // form reached from the dashboard's "Create Quote" button) with this
    // customer's contact info prefilled. We pass the clientId via the URL so
    // create-quote can look the client up and reset the form defaults once
    // the clients list loads. Saving creates an additional RCC quote linked
    // to this same existing customer.
    setLocation(`/create-quote?clientId=${client.id}`);
  };

  const form = useForm<ClientFormValues>({
    resolver: zodResolver(makeClientSchema(t)),
    defaultValues: {
      firstName: "",
      lastName: "",
      company: "",
      email: "",
      phone: "",
      address: "",
      city: "",
      state: "",
      zip: "",
      status: "active",
      notes: ""
    }
  });

  const onSubmit = (data: ClientFormValues) => {
    if (editingId) {
      updateMutation.mutate({ id: editingId, data }, {
        onSuccess: () => {
          invalidateCustomerData(queryClient);
          toast({ title: t("clients.updated") });
          handleCloseDialog();
        }
      });
    } else {
      createMutation.mutate({ data }, {
        onSuccess: () => {
          invalidateCustomerData(queryClient);
          toast({ title: t("clients.created") });
          handleCloseDialog();
        }
      });
    }
  };

  const handleCopyPortalLink = async (client: Client) => {
    const base = import.meta.env.BASE_URL.replace(/\/$/, "");
    let token = client.portalToken;
    if (!token) {
      try {
        const res = await fetch(`${base}/api/clients/${client.id}/portal-token`, { method: "POST" });
        if (!res.ok) throw new Error("Request failed");
        const data = await res.json();
        token = data.portalToken;
        queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() });
        // Portal-token rotation only affects the clients list, so the
        // narrower invalidation above is sufficient.
      } catch {
        toast({ title: t("clients.failedPortalLink"), variant: "destructive" });
        return;
      }
    }
    const url = `${window.location.origin}${base}/portal/${token}`;
    navigator.clipboard.writeText(url).then(() => {
      toast({ title: t("clients.portalLinkCopied"), description: t("clients.shareLinkHint") });
    });
  };

  const [sendingPortalLinkId, setSendingPortalLinkId] = useState<number | null>(null);
  const handleEmailPortalLink = async (client: Client) => {
    if (!client.email) {
      toast({ title: t("clients.portalLinkNoEmail"), variant: "destructive" });
      return;
    }
    setSendingPortalLinkId(client.id);
    try {
      const res = await fetch(`${BASE}/api/clients/${client.id}/send-portal-link`, { method: "POST" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Request failed");
      }
      // A token may have been minted server-side; refresh the list.
      queryClient.invalidateQueries({ queryKey: getListClientsQueryKey() });
      toast({ title: t("clients.portalLinkEmailed"), description: client.email });
    } catch {
      toast({ title: t("clients.portalLinkEmailFailed"), variant: "destructive" });
    } finally {
      setSendingPortalLinkId(null);
    }
  };

  const handleEdit = (client: Client) => {
    setEditingId(client.id);
    form.reset({
      firstName: client.firstName,
      lastName: client.lastName,
      company: client.company || "",
      email: client.email || "",
      phone: client.phone || "",
      address: client.address || "",
      city: client.city || "",
      state: client.state || "",
      zip: client.zip || "",
      status: client.status,
      notes: client.notes || ""
    });
    setIsDialogOpen(true);
  };

  const handleDelete = (id: number) => {
    if (confirm(t("clients.deleteConfirm"))) {
      deleteMutation.mutate({ id }, {
        onSuccess: () => {
          invalidateCustomerData(queryClient);
          toast({ title: t("clients.deleted") });
        }
      });
    }
  };

  const handleRestore = (id: number) => {
    restoreMutation.mutate({ id }, {
      onSuccess: () => {
        invalidateCustomerData(queryClient);
        toast({ title: t("clients.restored") });
      },
      onError: () => {
        toast({ title: t("clients.failedRestore"), variant: "destructive" });
      },
    });
  };

  const handleCloseDialog = () => {
    setIsDialogOpen(false);
    setTimeout(() => {
      setEditingId(null);
      form.reset();
    }, 200);
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader 
        title={t("page.clients.title")} 
        description={t("page.clients.desc")}
      >
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={() => { setEditingId(null); form.reset(); }} className="bg-primary hover:bg-primary/90 text-white shadow-lg shadow-primary/20 rounded-xl transition-all">
              <Plus className="mr-2 h-4 w-4" /> {t("clients.add")}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[600px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
            <div className="bg-secondary/50 p-6 border-b border-border/50 shrink-0">
              <DialogTitle className="text-2xl font-display">{editingId ? t("clients.editTitle") : t("clients.addTitle")}</DialogTitle>
            </div>
            <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col min-h-0 flex-1">
              <div className="p-6 space-y-6 overflow-y-auto min-h-0 flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.firstName")} *</label>
                  <Input {...form.register("firstName")} className="bg-background rounded-xl h-11" placeholder={t("clients.phFirstName")} />
                  {form.formState.errors.firstName && <p className="text-destructive text-xs">{form.formState.errors.firstName.message}</p>}
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.lastName")} *</label>
                  <Input {...form.register("lastName")} className="bg-background rounded-xl h-11" placeholder={t("clients.phLastName")} />
                  {form.formState.errors.lastName && <p className="text-destructive text-xs">{form.formState.errors.lastName.message}</p>}
                </div>
                <div className="space-y-2 col-span-2">
                  <label className="text-sm font-medium text-foreground">{t("form.company")} ({t("form.optional")})</label>
                  <Input {...form.register("company")} className="bg-background rounded-xl h-11" placeholder={t("clients.phCompany")} />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.email")}</label>
                  <Input {...form.register("email")} type="email" className="bg-background rounded-xl h-11" placeholder={t("clients.phEmail")} />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.phone")}</label>
                  <Input {...form.register("phone")} className="bg-background rounded-xl h-11" placeholder={t("clients.phPhone")} />
                </div>
                <div className="space-y-2 col-span-2">
                  <label className="text-sm font-medium text-foreground">{t("form.address")}</label>
                  <Input {...form.register("address")} className="bg-background rounded-xl h-11" placeholder={t("clients.phAddress")} />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.city")}</label>
                  <Input {...form.register("city")} className="bg-background rounded-xl h-11" placeholder={t("clients.phCity")} />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("form.state")} / {t("form.zip")}</label>
                  <div className="flex gap-2">
                    <Input {...form.register("state")} className="bg-background rounded-xl h-11 w-1/3" placeholder={t("clients.phState")} />
                    <Input {...form.register("zip")} className="bg-background rounded-xl h-11 w-2/3" placeholder={t("clients.phZip")} />
                  </div>
                </div>
              </div>
              </div>
              <DialogFooter className="p-6 border-t border-border/50 shrink-0">
                <Button type="button" variant="outline" onClick={handleCloseDialog} className="rounded-xl h-11">{t("form.cancel")}</Button>
                <Button type="submit" disabled={createMutation.isPending || updateMutation.isPending} className="rounded-xl h-11 bg-primary">
                  {editingId ? t("btn.saveChanges") : t("clients.add")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </PageHeader>

      <div className="bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden flex flex-col">
        <div className="p-4 border-b border-border/50 bg-secondary/20 flex flex-col sm:flex-row gap-4 justify-between">
          <div className="relative w-full sm:w-96">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input 
              placeholder={t("form.searchByNameRcc")} 
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 h-11 bg-background rounded-xl w-full border-border/60 focus-visible:ring-primary/20"
            />
          </div>
          <Button
            type="button"
            variant={showDeleted ? "default" : "outline"}
            onClick={() => setShowDeleted((v) => !v)}
            className="rounded-xl h-11"
            data-testid="toggle-show-deleted"
          >
            {showDeleted ? t("clients.showActive") : t("clients.showDeleted")}
          </Button>
        </div>

        <div className="overflow-x-auto">
          <Table className="min-w-[640px]">
            <TableHeader className="bg-muted/30">
              <TableRow className="hover:bg-transparent border-border/50">
                <TableHead className="font-semibold text-foreground py-4">{t("form.firstName")} / {t("form.company")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("table.contactInfo")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("table.status")}</TableHead>
                <TableHead className="font-semibold text-foreground">{t("table.jobs")}</TableHead>
                <TableHead className="font-semibold text-foreground text-right w-[80px]">{t("table.actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                Array(5).fill(0).map((_, i) => (
                  <TableRow key={i}>
                    <TableCell><Skeleton className="h-10 w-48" /></TableCell>
                    <TableCell><Skeleton className="h-10 w-32" /></TableCell>
                    <TableCell><Skeleton className="h-6 w-20 rounded-full" /></TableCell>
                    <TableCell><Skeleton className="h-6 w-16 ml-auto" /></TableCell>
                    <TableCell><Skeleton className="h-8 w-8 ml-auto" /></TableCell>
                  </TableRow>
                ))
              ) : clients?.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="h-32 text-center text-muted-foreground">
                    {showDeleted ? t("table.noClientsFound") : t("table.noClientsFound")}
                  </TableCell>
                </TableRow>
              ) : (
                clients?.map((client) => {
                  const isDeleted = !!client.deletedAt;
                  return (
                  <TableRow key={client.id} className="hover:bg-muted/20 border-border/50 transition-colors group">
                    <TableCell className="py-4">
                      <div className="font-semibold text-foreground text-base">
                        {client.firstName} {client.lastName}
                      </div>
                      {client.company && (
                        <div className="text-sm text-muted-foreground flex items-center mt-1">
                          <Building2 className="h-3 w-3 mr-1" /> {client.company}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-1.5 text-sm">
                        {client.phone && (
                          <span className="flex items-center text-muted-foreground"><Phone className="h-3.5 w-3.5 mr-2 text-foreground/50" /> {client.phone}</span>
                        )}
                        {client.email && (
                          <span className="flex items-center text-muted-foreground"><Mail className="h-3.5 w-3.5 mr-2 text-foreground/50" /> {client.email}</span>
                        )}
                        {!client.phone && !client.email && <span className="text-muted-foreground/50 italic">{t("table.noContactInfo")}</span>}
                      </div>
                    </TableCell>
                    <TableCell>
                      {isDeleted ? (
                        <Badge variant="outline" className="bg-destructive/10 text-destructive border-destructive/30">
                          {t("clients.statusDeleted")}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className={
                          client.status === 'active' ? 'bg-green-500/10 text-green-700 border-green-200' : 'bg-muted text-muted-foreground'
                        }>
                          {client.status === 'active' ? t("pmWorkers.active") : client.status === 'inactive' ? t("pmWorkers.inactive") : client.status}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {client.jobs && client.jobs.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 max-w-[260px]">
                          {client.jobs.map((job) => (
                            <Link
                              key={job.id}
                              href={`/jobs/${job.id}/folder`}
                              data-testid={`client-${client.id}-job-${job.id}`}
                            >
                              <Badge
                                variant="outline"
                                className="cursor-pointer bg-primary/5 text-primary border-primary/30 hover:bg-primary/10 transition-colors gap-1"
                                title={job.title}
                              >
                                <FolderOpen className="h-3 w-3" />
                                {job.rccNumber ? `RCC#${job.rccNumber}` : `#${job.id}`}
                              </Badge>
                            </Link>
                          ))}
                        </div>
                      ) : (
                        <span className="text-sm text-muted-foreground/60" aria-label={t("clients.jobs.none")}>
                          —
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity">
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48 rounded-xl">
                          {isDeleted ? (
                            <DropdownMenuItem
                              onClick={() => handleRestore(client.id)}
                              className="cursor-pointer"
                              data-testid={`restore-client-${client.id}`}
                            >
                              <Undo2 className="mr-2 h-4 w-4" /> {t("btn.restore")}
                            </DropdownMenuItem>
                          ) : (
                            <>
                              <DropdownMenuItem onClick={() => handleCopyPortalLink(client)} className="cursor-pointer">
                                <Link2 className="mr-2 h-4 w-4" /> {t("workers.copyPortalLink")}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => handleEmailPortalLink(client)}
                                disabled={sendingPortalLinkId === client.id}
                                className="cursor-pointer"
                                data-testid={`email-portal-link-${client.id}`}
                              >
                                <Mail className="mr-2 h-4 w-4" /> {t("clients.emailPortalLink")}
                              </DropdownMenuItem>
                              {client.status === "active" && (
                                <DropdownMenuItem
                                  onClick={() => handleOpenAddLead(client)}
                                  className="cursor-pointer"
                                  data-testid={`add-lead-${client.id}`}
                                >
                                  <FilePlus2 className="mr-2 h-4 w-4" /> {t("clients.addLead.action")}
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => handleEdit(client)} className="cursor-pointer">
                                <Pencil className="mr-2 h-4 w-4" /> {t("btn.edit")}
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => handleDelete(client.id)} className="cursor-pointer text-destructive focus:text-destructive">
                                <Trash2 className="mr-2 h-4 w-4" /> {t("btn.delete")}
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

    </motion.div>
  );
}
